/**
 * The shipped factory engine: Agents Hub. It owns discovery and probing of externally
 * installed agentic Harnesses through the narrow injected client; the generic engine flow
 * only selects it and renders its journey. No provider credential is read or stored here.
 */
import { AgentsHub } from "agents-hub";
import type { RuntimeView } from "agents-hub";
import type {
  FactoryAction,
  FactoryEngine,
  FactoryEngineDescriptor,
  FactoryGuide,
  FactoryJourney,
  FactoryJourneyViewModel,
  FactoryRow,
  FactoryRowState,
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
  readonly adaptations: readonly {
    readonly entry: string;
    readonly supportedProfiles: readonly string[];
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
}

export const AGENTS_HUB_ENGINE_DESCRIPTOR: FactoryEngineDescriptor = {
  id: "agents-hub",
  label: "Agents Hub",
  optionLabel: "Agents Hub / 外部 Harness",
};

type Phase =
  | "idle"
  | "checking"
  | "ready"
  | "no-runtimes"
  | "untrusted"
  | "probe-failed"
  | "auth-unavailable"
  | "stopped";

const TITLE: Readonly<Record<Phase, string>> = {
  idle: "准备检查外部 Harness",
  checking: "正在检查外部 Harness",
  ready: "外部 Harness 已就绪",
  "no-runtimes": "未找到可用的外部 Harness",
  untrusted: "外部 Harness 未通过信任检查",
  "probe-failed": "外部 Harness 探测失败",
  "auth-unavailable": "宿主认证不可用",
  stopped: "检查已停止",
};

const ROW_STATUS: Readonly<Record<Phase, string>> = {
  idle: "等待",
  checking: "检查中",
  ready: "已就绪",
  "no-runtimes": "未找到",
  untrusted: "未通过信任检查",
  "probe-failed": "探测失败",
  "auth-unavailable": "认证不可用",
  stopped: "已停止",
};

const ROW_STATE: Readonly<Record<Phase, FactoryRowState>> = {
  idle: "waiting",
  checking: "checking",
  ready: "verified",
  "no-runtimes": "attention",
  untrusted: "attention",
  "probe-failed": "attention",
  "auth-unavailable": "attention",
  stopped: "stopped",
};

const ATTENTION: Readonly<Record<Phase, true | undefined>> = {
  idle: undefined,
  checking: undefined,
  ready: undefined,
  "no-runtimes": true,
  untrusted: true,
  "probe-failed": true,
  "auth-unavailable": true,
  stopped: undefined,
};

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
        adaptations: view.adaptations.map((adaptation) => ({
          entry: adaptation.entry,
          supportedProfiles: adaptation.supportedProfiles,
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

interface CheckOutcome {
  readonly phase: Phase;
  readonly candidates: readonly AgentsHubRuntimeView[];
  readonly current: AgentsHubRuntimeView | null;
  readonly untrusted: readonly string[];
  readonly probeFailed: readonly string[];
}

function guideFor(
  phase: Phase,
  current: AgentsHubRuntimeView | null,
  untrusted: readonly string[],
  probeFailed: readonly string[],
): { readonly title: string; readonly steps: readonly { readonly detail: string; readonly command?: string }[] } {
  const harness = current?.entry ?? "外部 Harness";
  switch (phase) {
    case "idle":
      return {
        title: TITLE.idle,
        steps: [{ detail: "点击“重新检查”发现本机可用的外部 Harness。" }],
      };
    case "ready":
      return {
        title: TITLE.ready,
        steps: [
          { detail: `当前 Harness：${harness}。` },
          { detail: "点击“进入工厂”开始使用 Foreman 脑。" },
        ],
      };
    case "no-runtimes":
      return {
        title: TITLE["no-runtimes"],
        steps: [
          {
            detail:
              "请先安装任一支持 ACP 的外部 Harness，例如 Claude Code、Codex、Pi 或 OMP（请从各自官方网站安装并完成登录）。",
          },
          { detail: "安装完成后点击“重新检查”。" },
        ],
      };
    case "untrusted":
      return {
        title: TITLE.untrusted,
        steps: [
          { detail: `以下 Harness 未通过本机信任检查：${untrusted.join("、") || harness}。` },
          { detail: "请确认它们来自可信来源，然后点击“重新检查”。" },
        ],
      };
    case "probe-failed":
      return {
        title: TITLE["probe-failed"],
        steps: [
          { detail: `无法完成对 ${probeFailed.join("、") || harness} 的 agentic 探测。` },
          { detail: "请确认该 Harness 可在终端正常运行，然后点击“重新检查”。" },
        ],
      };
    case "auth-unavailable":
      return {
        title: TITLE["auth-unavailable"],
        steps: [
          { detail: `${harness} 需要宿主认证才能运行。` },
          { detail: "请先在本机完成该 Harness 自身的登录，然后点击“重新检查”。" },
        ],
      };
    case "stopped":
      return {
        title: TITLE.stopped,
        steps: [
          { detail: "检查已由用户停止。" },
          { detail: "点击“重新检查”重新发现外部 Harness。" },
        ],
      };
    case "checking":
      return { title: TITLE.checking, steps: [] };
  }
}

/** Builds the Agents Hub engine; its journey runs only when the selection flow selects it. */
export function createAgentsHubEngine(options: AgentsHubEngineOptions = {}): FactoryEngine {
  const client = options.client ?? createAgentsHubClient();
  return {
    descriptor: AGENTS_HUB_ENGINE_DESCRIPTOR,
    create(): FactoryJourney {
      let phase: Phase = "idle";
      let finished = false;
      let started = false;
      let disposed = false;
      let operation = 0;
      let latestCheck = 0;
      let candidatePreference = 0;
      let candidates: readonly AgentsHubRuntimeView[] = [];
      let current: AgentsHubRuntimeView | null = null;
      let untrusted: readonly string[] = [];
      let probeFailed: readonly string[] = [];
      const listeners = new Set<() => void>();

      const notify = () => {
        if (disposed) return;
        for (const listener of listeners) listener();
      };

      const apply = (outcome: CheckOutcome): void => {
        phase = outcome.phase;
        candidates = outcome.candidates;
        current = outcome.current;
        untrusted = outcome.untrusted;
        probeFailed = outcome.probeFailed;
        notify();
      };

      const runCheck = (): void => {
        if (disposed) return;
        const seq = ++operation;
        latestCheck = seq;
        finished = false;
        phase = "checking";
        notify();

        const bounded = async (): Promise<void> => {
          let outcome: CheckOutcome | null = null;
          try {
            const discovery = await client.discover();
            const agentic = new Set(
              discovery.adaptations
                .filter((adaptation) => adaptation.supportedProfiles.includes("agentic"))
                .map((adaptation) => adaptation.entry),
            );
            const available = discovery.runtimes.filter((runtime) => agentic.has(runtime.entry));
            if (available.length === 0) {
              if (discovery.untrusted.length > 0) {
                outcome = {
                  phase: "untrusted",
                  candidates: [],
                  current: null,
                  untrusted: discovery.untrusted,
                  probeFailed: [],
                };
              } else if (discovery.probeFailed.length > 0) {
                outcome = {
                  phase: "probe-failed",
                  candidates: [],
                  current: null,
                  untrusted: [],
                  probeFailed: discovery.probeFailed,
                };
              } else {
                outcome = {
                  phase: "no-runtimes",
                  candidates: [],
                  current: null,
                  untrusted: [],
                  probeFailed: [],
                };
              }
            } else {
              const selected = available[candidatePreference % available.length];
              try {
                await client.probeFor(selected, "agentic");
                outcome = {
                  phase: "ready",
                  candidates: available,
                  current: selected,
                  untrusted: [],
                  probeFailed: [],
                };
              } catch (error) {
                const code = refusalCode(error);
                const auth = code === "HOST_AUTH_UNAVAILABLE";
                outcome = {
                  phase: auth ? "auth-unavailable" : "probe-failed",
                  candidates: available,
                  current: selected,
                  untrusted: [],
                  probeFailed: auth ? [] : [selected.entry],
                };
              }
            }
          } catch (error) {
            const auth = refusalCode(error) === "HOST_AUTH_UNAVAILABLE";
            outcome = {
              phase: auth ? "auth-unavailable" : "probe-failed",
              candidates: [],
              current: null,
              untrusted: [],
              probeFailed: auth ? [] : ["外部 Harness"],
            };
          } finally {
            if (!disposed && seq === latestCheck) {
              try {
                await client.close?.();
              } catch {
                // A close failure is not a check answer; the next check opens cleanly.
              }
            }
          }
          if (seq !== operation || disposed || outcome === null) return;
          apply(outcome);
        };
        void bounded();
      };

      const stop = (): void => {
        if (disposed || phase !== "checking") return;
        operation += 1;
        phase = "stopped";
        notify();
      };

      const enterFactory = (): void => {
        if (disposed || phase !== "ready" || finished) return;
        finished = true;
        notify();
      };

      const switchHarness = (): void => {
        if (disposed || candidates.length <= 1) return;
        candidatePreference += 1;
        runCheck();
      };

      const recheck = (): void => {
        candidatePreference = 0;
        runCheck();
      };

      const action = (label: string, run: () => void): FactoryAction => ({ label, run });

      const derive = (): FactoryJourneyViewModel => {
        const shown = finished ? "finish" : phase;
        const stage: OnboardingStage = shown === "ready" || shown === "finish" ? 2 : 0;
        const busy = phase === "checking";
        const ready = phase === "ready";
        const multiple = candidates.length > 1;
        const status =
          ready && current !== null ? `${current.entry} ${ROW_STATUS.ready}` : ROW_STATUS[phase];
        const row: FactoryRow = {
          id: "harness",
          label: "外部 Harness",
          purpose: "运行 Foreman 脑",
          state: ROW_STATE[phase],
          status,
        };

        const guideTitle = guideFor(phase, current, untrusted, probeFailed);
        let guide: FactoryGuide | null = null;
        if (!busy && !finished) {
          guide = {
            title: guideTitle.title,
            steps: guideTitle.steps,
          };
          if (ready) {
            guide = {
              ...guide,
              action: { label: "重新检查", run: recheck, busy: false, failure: null },
            };
          } else if (multiple) {
            guide = {
              ...guide,
              action: { label: "改用下一个 Harness", run: switchHarness, busy: false, failure: null },
            };
          }
        }

        let primaryAction: FactoryAction | null = null;
        let secondaryAction: FactoryAction | null = null;
        if (finished) {
          primaryAction = null;
        } else if (ready) {
          primaryAction = action("进入工厂", enterFactory);
          if (multiple) secondaryAction = action("改用下一个 Harness", switchHarness);
        } else if (busy) {
          primaryAction = null;
          secondaryAction = action("停止检查", stop);
        } else {
          primaryAction = action("重新检查", recheck);
        }

        return {
          scene: shown,
          stage,
          litFactory: ready || finished,
          title: finished ? "已完成设置" : TITLE[phase],
          busy,
          needsAttention: ATTENTION[phase] === true,
          rows: [row],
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
          runCheck();
        },
        setFocused(focused) {
          if (disposed || !focused) return;
          // A lifecycle return rechecks blocking answers with the same Harness, never ready or running.
          if (finished || ATTENTION[phase] !== true) return;
          runCheck();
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
          candidates = [];
          current = null;
          untrusted = [];
          probeFailed = [];
          candidatePreference = 0;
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
