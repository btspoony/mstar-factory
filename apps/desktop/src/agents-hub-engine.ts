/**
 * Shipped factory engine adapter over `agents-hub` (0.7.0+). Owns discovery and
 * probing of externally installed agentic runtimes; no credential is read or stored here.
 */
import { AgentsHub } from "agents-hub";
import type { DoctorReportView, HarnessIconView, RuntimeSummaryView, RuntimeView, TrustFailureReason } from "agents-hub";
import type { ExternalBrainCatalogTier } from "../../../packages/hub/src/external-brain-port.ts";
import { AGENT_CATALOG, POPULAR_AGENTS, agentName } from "./agents-hub-catalog";
import type {
  EngineChoiceState, FactoryAction, FactoryCatalogItem, FactoryEngine, FactoryEngineChoice,
  FactoryEngineDescriptor, FactoryGuide, FactoryJourney, FactoryJourneyViewModel,
} from "./engine-flow";

export interface AgentsHubRuntimeView {
  readonly handle: string;
  readonly entry: string;
}

export interface AgentsHubDiscoveryView {
  readonly runtimes: readonly AgentsHubRuntimeView[];
  readonly notInstalled: readonly string[];
  readonly untrusted: readonly string[];
  readonly probeFailed: readonly string[];
  readonly probeFailedReasons?: readonly { readonly entry: string; readonly reason: string }[];
  readonly untrustedReasons?: readonly { readonly entry: string; readonly reason: string; readonly trustReason?: TrustFailureReason | null }[];
  readonly adaptations: readonly { readonly entry: string; readonly supportedProfiles: readonly string[]; readonly catalogTier?: ExternalBrainCatalogTier }[];
}

export interface AgentsHubEngineClient {
  discover(): Promise<AgentsHubDiscoveryView>;
  probeFor(runtime: AgentsHubRuntimeView, profile: "agentic"): Promise<unknown>;
  doctor?(entry?: string): Promise<DoctorReportView>;
  close?(): Promise<void>;
}

interface AgentsHubEngineOptions {
  readonly client?: AgentsHubEngineClient;
  readonly onSetupComplete?: (entry: string) => void | boolean | Promise<void | boolean>;
  readonly retryDelayMs?: number;
}

export const AGENTS_HUB_ENGINE_DESCRIPTOR: FactoryEngineDescriptor = { id: "agents-hub", label: "驱动引擎", optionLabel: "驱动引擎" };
export const PERSISTENCE_ERROR = "无法保存偏好设置：请检查磁盘空间与写入权限后重试。";
export const PERSISTENCE_GUIDE_TITLE = "无法保存偏好设置";

type Phase = "idle" | "checking" | "ready" | "empty" | "stopped" | "auth-unavailable" | "probe-failed";
type EngineState = EngineChoiceState;

interface DiscoveredEngine {
  readonly entry: string;
  readonly runtime: AgentsHubRuntimeView | null;
  readonly catalogTier: ExternalBrainCatalogTier;
  state: EngineState;
  trustReason?: TrustFailureReason;
}

const PHASE_TITLE: Readonly<Record<Phase, string>> = {
  idle: "准备选择驱动引擎", checking: "正在扫描本机驱动引擎", ready: "选择驱动引擎",
  empty: "未找到可用的驱动引擎", stopped: "检查已停止",
  "auth-unavailable": "宿主认证不可用", "probe-failed": "驱动引擎探测失败",
};

export const ENGINE_STATUS: Readonly<Record<EngineState, string>> = {
  ready: "已就绪", pending: "待检测", checking: "检查中",
  auth_unavailable: "需登录", untrusted: "未通过信任", probe_failed: "探测失败",
};

const ENGINE_STATUS_GLYPH: Readonly<Record<EngineState, string>> = {
  ready: "✓", pending: "○", checking: "⋯",
  auth_unavailable: "!", untrusted: "■", probe_failed: "×",
};

const ENGINE_STATUS_TONE: Readonly<Record<EngineState, string>> = {
  ready: "text-positive", pending: "text-ink-dim", checking: "text-accent",
  auth_unavailable: "text-warn", untrusted: "text-danger", probe_failed: "text-danger",
};

const ENGINE_STATUS_HINT: Readonly<Record<EngineState, string>> = {
  ready: "保存成功后，下次启动将直接进入工厂。",
  pending: "已排队，将在当前检查完成后开始。",
  checking: "正在检查本机连接和授权状态……",
  auth_unavailable: "在终端完成登录后重新检查。",
  untrusted: "在终端核对入口来源和文件权限后重新检查。",
  probe_failed: "暂时无法确认运行状态，请检查后可重新检查。",
};

export function engineStateDisplay(
  state: EngineChoiceState,
  hints?: Partial<Record<EngineChoiceState, string>>,
): { readonly glyph: string; readonly tone: string; readonly text: string; readonly hint: string } {
  return {
    glyph: ENGINE_STATUS_GLYPH[state],
    tone: ENGINE_STATUS_TONE[state],
    text: ENGINE_STATUS[state],
    hint: hints?.[state] ?? ENGINE_STATUS_HINT[state],
  };
}

function monogram(name: string): string {
  const words = name.match(/[A-Za-z0-9]+/g) ?? [];
  const first = words[0] ?? "?";
  return (words.length >= 2 ? first[0] + words[1][0] : first.slice(0, 2)).toUpperCase();
}

/** Official agents-hub icon, or a deterministic monogram when the harness ships none. */
export function engineIcon(entry: string): HarnessIconView {
  const name = agentName(entry);
  const icon = AgentsHub.harnessIconOrFallback(entry, name);
  if (icon.kind === "official" && icon.paths.length > 0) return icon;
  return { ...icon, initials: icon.initials?.trim() || monogram(name) };
}

const needsAttentionState = (state: EngineState): boolean =>
  state === "auth_unavailable" || state === "untrusted" || state === "probe_failed";

const toCatalogItem = (e: (typeof AGENT_CATALOG)[number]): FactoryCatalogItem => ({
  id: e.entry, label: e.name, transportLabel: e.transportLabel, guidance: e.guidance,
});
const CATALOG = AGENT_CATALOG.map(toCatalogItem);
const CURATED = POPULAR_AGENTS.map(toCatalogItem);
const CURATED_PRIORITY = new Map<string, number>(POPULAR_AGENTS.map((item, index) => [item.entry, index]));
const CATALOG_PRIORITY = new Map<string, number>(
  AGENT_CATALOG.map((item, index) => [item.entry, POPULAR_AGENTS.length + index]),
);
const MAX_PARALLEL_PROBES = 2;

/** Curated engines rank first, then the remaining catalog entries. */
export function enginePriority(entry: string): number {
  return (
    CURATED_PRIORITY.get(entry) ??
    CATALOG_PRIORITY.get(entry) ??
    POPULAR_AGENTS.length + AGENT_CATALOG.length
  );
}

const TRUST_REASON_GUIDANCE: Readonly<Record<TrustFailureReason, string>> = {
  unreadable: "无法读取该引擎的入口文件，请确认文件存在且当前用户可读。",
  not_regular_file: "该引擎的入口不是普通文件，请改用真实的普通可执行文件。",
  not_executable: "该引擎入口缺少可执行权限，请添加可执行权限后重试。",
  world_writable: "该引擎入口对其他用户可写，请收紧写权限，仅保留当前用户可写。",
  foreign_owner: "该引擎入口归属于其他用户，请确认文件归属为当前用户后重试。",
  identity_unobservable: "无法确认该引擎入口的文件身份，请检查入口文件状态后重试。",
  identity_changed: "该引擎入口在检查期间发生变化，请确认入口未被替换后重新检查。",
  shebang_chain_too_deep: "该引擎入口的解释器链过深，请使用更直接的解释器启动入口。",
  shebang_line_too_long: "该引擎入口的首行脚本声明过长，请缩短首行解释器声明。",
  shebang_not_utf8: "该引擎入口的首行脚本声明编码无效，请将其改为有效的 UTF-8 文本。",
  empty_shebang: "该引擎入口缺少有效的脚本解释器声明，请修正首行脚本声明。",
  shebang_not_absolute: "该引擎入口的脚本解释器路径不是绝对路径，请改用绝对路径的解释器。",
  dacl_unreadable: "无法读取该引擎入口的访问控制列表，请检查文件访问控制设置。",
  untrusted_dacl: "该引擎入口的访问控制列表未通过信任检查，请收紧文件访问控制权限。",
  untrusted_owner: "该引擎入口的所有者未通过信任检查，请确认文件归属为可信用户。",
  unsupported_platform: "当前平台不支持该信任检查方式，请在受支持的平台上使用可信入口。",
};

const PHASE_GUIDE_STEPS: Partial<Record<Phase, readonly string[]>> = {
  empty: ["安装并登录右侧任一驱动引擎后点击“重新扫描”，无需在本应用填写 API Key。", "也可以展开“查看全部 26 个支持列表”，查看全部已支持的驱动引擎。"],
  "auth-unavailable": ["本机宿主认证暂不可用，无法读取已安装的驱动引擎。", "请确认本机账号状态后点击“重新扫描”。"],
  "probe-failed": ["无法读取本机已安装的驱动引擎列表。", "请稍后点击“重新扫描”重试。"],
};

const RECOVERY_COPY: Partial<Record<EngineState, readonly [title: string, step1: string, done: string]>> = {
  auth_unavailable: ["尚未完成登录授权", "{n} 需要先在本机完成自身登录。请在终端按 {n} 官方说明完成登录，无需在本应用填写 API Key。", "登录完成后"],
  untrusted: ["未通过本机信任检查", "{n} 的可执行入口或配置文件未通过本机信任检查。请确认它来自可信来源，并检查相关文件权限。", "修正后"],
  probe_failed: ["探测失败", "无法确认 {n} 的运行能力。请确认 {n} 可在终端正常运行。", "确认后"],
};

/** Real login or presence-check commands mirrored from onboarding-p1.html `commands`. */
const RECOVERY_COMMANDS: Readonly<Record<string, string>> = {
  claude: "claude",
  codex: "codex login",
  "cursor-agent": "cursor-agent login",
  qwen: "command -v qwen",
  gemini: "command -v gemini",
};

/** The recovery command for one engine, or null when onboarding defines none. */
export function recoveryCommand(entry: string): string | null {
  return RECOVERY_COMMANDS[entry] ?? null;
}

/** Concise Chinese recovery copy for one engine state, shared by onboarding and the switcher. */
export function recoveryCopy(
  entry: string,
  state: EngineChoiceState,
): { readonly title: string; readonly step: string; readonly done: string; readonly command: string | null } | null {
  const copy = RECOVERY_COPY[state];
  if (!copy) return null;
  const name = agentName(entry);
  return {
    title: `${name} ${copy[0]}`,
    step: copy[1].replaceAll("{n}", name),
    done: copy[2],
    command: recoveryCommand(entry),
  };
}

function fromSummaries(rows: readonly RuntimeSummaryView[]): AgentsHubDiscoveryView {
  const runtimes: AgentsHubRuntimeView[] = [];
  const notInstalled: string[] = [];
  const untrusted: string[] = [];
  const probeFailed: string[] = [];
  const untrustedReasons: NonNullable<AgentsHubDiscoveryView["untrustedReasons"]>[number][] = [];
  const adaptations: AgentsHubDiscoveryView["adaptations"][number][] = [];
  for (const row of rows) {
    adaptations.push({ entry: row.entry, supportedProfiles: row.adaptation.supportedProfiles, catalogTier: row.catalogTier });
    if (row.status === "verified" && row.runtime) runtimes.push({ handle: row.runtime.handle, entry: row.runtime.entry });
    else if (row.status === "not_installed") notInstalled.push(row.entry);
    else if (row.status === "probe_failed") probeFailed.push(row.entry);
    else if (row.status === "untrusted") {
      untrusted.push(row.entry);
      untrustedReasons.push({ entry: row.entry, reason: "untrusted_executable", ...(row.trustFailureReason != null ? { trustReason: row.trustFailureReason } : {}) });
    }
  }
  return { runtimes, notInstalled, untrusted, probeFailed, untrustedReasons, adaptations };
}

/** Builds the default client; the hub opens lazily and is closed after each bounded check. */
export function createAgentsHubClient(open: () => Promise<AgentsHub> = () => AgentsHub.open()): AgentsHubEngineClient {
  let hub: AgentsHub | null = null;
  let opening: { promise: Promise<AgentsHub>; closed: boolean; cleanup: Promise<void> | null } | null = null;

  const closeOpened = async (pending: { cleanup: Promise<void> | null }, current: AgentsHub): Promise<void> => {
    pending.cleanup ??= Promise.resolve(current.close()).catch(() => {});
    await pending.cleanup;
  };

  const opened = async (): Promise<AgentsHub> => {
    if (hub !== null) return hub;
    const pending = (opening ??= { promise: open(), closed: false, cleanup: null });
    try {
      const current = await pending.promise;
      if (pending.closed) { await closeOpened(pending, current); throw new Error("AGENTS_HUB_CLOSED"); }
      hub = current;
      return current;
    } finally {
      if (opening === pending) opening = null;
    }
  };

  return {
    async discover() {
      const current = await opened();
      if (typeof current.discoverSummary === "function") return fromSummaries(await current.discoverSummary());
      const view = await current.discover();
      return {
        runtimes: view.runtimes.map(({ handle, entry }) => ({ handle, entry })),
        notInstalled: view.notInstalled, untrusted: view.untrusted, probeFailed: view.probeFailed,
        probeFailedReasons: (view.probeFailedReasons ?? []).map(({ entry, reason }) => ({ entry, reason })),
        untrustedReasons: (view.untrustedReasons ?? []).map(({ entry, reason, trustReason }) => ({ entry, reason, ...(trustReason != null ? { trustReason } : {}) })),
        adaptations: view.adaptations.map(({ entry, supportedProfiles, catalogTier }) => ({ entry, supportedProfiles, catalogTier })),
      };
    },
    probeFor: async (runtime, profile) => await (await opened()).probeFor(runtime as RuntimeView, profile),
    doctor: async (entry) => await (await opened()).doctor({ probe: true, ...(entry ? { entry } : {}) }),
    async close() {
      const current = hub;
      hub = null;
      if (current !== null) return void (await current.close());
      const pending = opening;
      if (pending === null) return;
      pending.closed = true;
      try { await closeOpened(pending, await pending.promise); } catch { /* Failed open left no hub. */ }
    },
  };
}

function discoveredEngines(discovery: AgentsHubDiscoveryView): DiscoveredEngine[] {
  const tiers = new Map<string, ExternalBrainCatalogTier>();
  for (const a of discovery.adaptations) {
    if (a.supportedProfiles.includes("agentic") && !tiers.has(a.entry)) tiers.set(a.entry, a.catalogTier ?? "unavailable");
  }
  const trustReasons = new Map<string, TrustFailureReason>();
  for (const item of discovery.untrustedReasons ?? []) {
    if (item.trustReason != null && !trustReasons.has(item.entry)) trustReasons.set(item.entry, item.trustReason);
  }
  const seen = new Set<string>();
  const engines: DiscoveredEngine[] = [];
  const push = (entry: string, runtime: AgentsHubRuntimeView | null, state: EngineState, trustReason?: TrustFailureReason) => {
    if (seen.has(entry)) return;
    seen.add(entry);
    engines.push({ entry, runtime, catalogTier: tiers.get(entry) ?? "unavailable", state, ...(trustReason !== undefined ? { trustReason } : {}) });
  };
  const runtimes = [...discovery.runtimes].sort((a, b) => enginePriority(a.entry) - enginePriority(b.entry));
  for (const runtime of runtimes) if (tiers.has(runtime.entry)) push(runtime.entry, runtime, "pending");
  for (const entry of discovery.untrusted) push(entry, null, "untrusted", trustReasons.get(entry));
  for (const entry of discovery.probeFailed) push(entry, null, "probe_failed");
  return engines;
}

function recoveryGuide(entry: string, state: EngineState, retry: () => void, trustReason?: TrustFailureReason): FactoryGuide | null {
  const copy = recoveryCopy(entry, state);
  if (!copy) return null;
  const name = agentName(entry);
  const steps: FactoryGuide["steps"][number][] = [
    { detail: copy.step, ...(copy.command !== null ? { command: copy.command } : {}) },
    { detail: `${copy.done}点击“重新检查 ${name}”，或直接改选右侧其他驱动引擎。` },
  ];
  if (state === "untrusted" && trustReason !== undefined) steps.push({ detail: TRUST_REASON_GUIDANCE[trustReason] });
  return { title: copy.title, steps, action: { label: `重新检查 ${name}`, run: retry, busy: false, failure: null } };
}

/** Builds the driving-engine journey; it runs only when the selection flow selects it. */
export function createAgentsHubEngine(options: AgentsHubEngineOptions = {}): FactoryEngine {
  const client = options.client ?? createAgentsHubClient();
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 250);
  const backoff = () => (retryDelayMs <= 0 ? Promise.resolve() : new Promise<void>((r) => setTimeout(r, retryDelayMs)));
  return {
    descriptor: AGENTS_HUB_ENGINE_DESCRIPTOR,
    create(): FactoryJourney {
      let phase: Phase = "idle";
      let finished = false;
      let started = false;
      let disposed = false;
      let operation = 0;
      let latestCheck = 0;
      let probesInFlight = 0;
      let queue: string[] = [];
      let clientClosed = false;
      let engines: DiscoveredEngine[] = [];
      let selectedEntry: string | null = null;
      let entering = false;
      let persistenceError: string | null = null;
      const listeners = new Set<() => void>();

      const notify = () => { if (!disposed) for (const listener of listeners) listener(); };

      async function closeWhenIdle(): Promise<void> {
        if (clientClosed || probesInFlight > 0 || queue.length > 0) return;
        clientClosed = true;
        try { await client.close?.(); } catch { /* Next check opens cleanly. */ }
      }

      function probeQueue(): DiscoveredEngine[] {
        const pending = engines
          .filter((item) => item.runtime !== null && item.state === "pending")
          .sort((a, b) => enginePriority(a.entry) - enginePriority(b.entry));
        const index = selectedEntry === null ? -1 : pending.findIndex((item) => item.entry === selectedEntry);
        if (index > 0) pending.unshift(...pending.splice(index, 1));
        return pending;
      }

      function startProbe(engine: DiscoveredEngine): void {
        if (disposed || phase !== "ready" || probesInFlight >= MAX_PARALLEL_PROBES) return;
        if (engine.state !== "pending" || !engine.runtime) return;
        probesInFlight += 1;
        engine.state = "checking";
        const seq = operation;
        const { entry, runtime } = engine;
        notify();
        void (async () => {
          let next: EngineState = "probe_failed";
          let nextTrustReason: TrustFailureReason | undefined;
          for (let attempt = 1; attempt <= 2; attempt += 1) {
            try {
              await client.probeFor(runtime, "agentic");
              next = "ready";
              break;
            } catch (error) {
              const code = AgentsHub.parseRefusal(error)?.code ?? null;
              if (code === "HOST_AUTH_UNAVAILABLE") { next = "auth_unavailable"; break; }
              if (code === "UNTRUSTED_FILE") { next = "untrusted"; nextTrustReason = AgentsHub.refusalTrustReason(error) ?? undefined; break; }
              if (attempt >= 2 || disposed || seq !== operation) break;
              await backoff();
              if (disposed || seq !== operation) break;
            }
          }
          probesInFlight -= 1;
          if (disposed) return;
          if (seq !== operation) {
            if (phase === "ready") pumpProbes();
            else if (phase !== "checking" && probesInFlight === 0 && queue.length === 0) void closeWhenIdle();
            return;
          }
          const target = engines.find((item) => item.entry === entry);
          if (target) { target.state = next; target.trustReason = next === "untrusted" ? nextTrustReason : undefined; }
          notify();
          pumpProbes();
        })();
      }

      function pumpProbes(): void {
        if (disposed) return;
        if (phase !== "ready") {
          if (probesInFlight === 0) void closeWhenIdle();
          return;
        }
        while (probesInFlight < MAX_PARALLEL_PROBES && queue.length > 0) {
          const entry = queue.shift()!;
          const engine = engines.find((item) => item.entry === entry);
          if (!engine || engine.state !== "pending" || !engine.runtime) continue;
          startProbe(engine);
        }
        if (probesInFlight === 0 && queue.length === 0) void closeWhenIdle();
      }

      const runScan = (preserveEntry: string | null): void => {
        if (disposed) return;
        const seq = ++operation;
        latestCheck = seq;
        finished = false;
        phase = "checking";
        engines = [];
        selectedEntry = null;
        persistenceError = null;
        queue = [];
        clientClosed = false;
        notify();
        void (async () => {
          let discovery: AgentsHubDiscoveryView | null = null;
          let error: unknown = null;
          try { discovery = await client.discover(); } catch (caught) { error = caught; }
          if (disposed) return;
          if (seq !== operation) { if (seq === latestCheck && probesInFlight === 0) await closeWhenIdle(); return; }
          if (discovery === null) {
            phase = AgentsHub.parseRefusal(error)?.code === "HOST_AUTH_UNAVAILABLE" ? "auth-unavailable" : "probe-failed";
            notify();
            await closeWhenIdle();
            return;
          }
          const next = discoveredEngines(discovery);
          engines = next;
          if (next.length === 0) { phase = "empty"; notify(); await closeWhenIdle(); return; }
          selectedEntry = preserveEntry !== null && next.some((item) => item.entry === preserveEntry) ? preserveEntry : null;
          phase = "ready";
          queue = probeQueue().map((item) => item.entry);
          notify();
          pumpProbes();
        })();
      };

      const selectEngine = (entry: string): void => {
        if (disposed || finished || phase !== "ready") return;
        const target = engines.find((item) => item.entry === entry);
        if (!target) return;
        if (selectedEntry !== entry) { selectedEntry = entry; persistenceError = null; }
        if (target.state === "pending") {
          queue = [entry, ...queue.filter((key) => key !== entry)];
          pumpProbes();
        }
        notify();
      };

      const stop = () => {
        if (disposed || phase !== "checking") return;
        operation += 1; phase = "stopped"; engines = []; selectedEntry = null; queue = []; notify();
      };
      const enterFactory = () => {
        if (disposed || finished || entering || phase !== "ready") return;
        const selected = engines.find((item) => item.entry === selectedEntry);
        if (!selected || selected.state !== "ready") return;
        const fail = () => {
          entering = false;
          finished = false;
          persistenceError = PERSISTENCE_ERROR;
          notify();
        };
        persistenceError = null;
        let result: void | boolean | Promise<void | boolean>;
        try {
          result = options.onSetupComplete?.(selected.entry);
        } catch {
          fail();
          return;
        }
        if (result === false) { fail(); return; }
        const pending = typeof result === "object" && result !== null && "then" in result ? result : null;
        if (pending === null) {
          finished = true;
          notify();
          return;
        }
        entering = true;
        notify();
        void Promise.resolve(pending).then(
          (ok) => {
            if (disposed) return;
            if (ok === false) { fail(); return; }
            entering = false;
            finished = true;
            notify();
          },
          () => { if (!disposed) fail(); },
        );
      };
      const rescan = () => { if (!disposed && !finished) runScan(null); };
      const recheckSelected = () => { if (!disposed && !finished) runScan(selectedEntry); };

      const derive = (): FactoryJourneyViewModel => {
        const selected = engines.find((item) => item.entry === selectedEntry) ?? null;
        const ready = selected?.state === "ready";
        const busy = phase === "checking";
        const choices: readonly FactoryEngineChoice[] = engines.map((item) => ({
          id: item.entry, label: agentName(item.entry), state: item.state, status: ENGINE_STATUS[item.state],
          selected: item.entry === selectedEntry, select: () => selectEngine(item.entry),
        }));
        const phaseSteps = PHASE_GUIDE_STEPS[phase];
        const persistenceGuide: FactoryGuide | null =
          persistenceError !== null && phase === "ready" && selected?.state === "ready"
            ? { title: PERSISTENCE_GUIDE_TITLE, steps: [] }
            : null;
        const guide = busy || finished ? null
          : persistenceGuide
            ?? (phaseSteps ? { title: PHASE_TITLE[phase], steps: phaseSteps.map((detail) => ({ detail })) }
            : phase === "ready" && selected && needsAttentionState(selected.state)
              ? recoveryGuide(selected.entry, selected.state, recheckSelected, selected.trustReason) : null);
        const primaryAction: FactoryAction | null = finished ? null
          : {
              label: persistenceError !== null && phase === "ready" && ready ? "重试保存" : "进入工厂 →",
              run: enterFactory,
              enabled: ready && !entering,
            };
        const secondaryAction: FactoryAction | null = finished ? null
          : phase === "checking" ? { label: "停止检查", run: stop } : { label: "重新扫描", run: rescan };
        return {
          scene: finished ? "finish" : phase, stage: ready || finished ? 2 : 0, litFactory: ready || finished,
          title: finished ? "已完成设置" : phase === "ready" && ready ? "驱动引擎已就绪" : PHASE_TITLE[phase],
          busy, needsAttention: Boolean(phaseSteps) || (selected !== null && needsAttentionState(selected.state)),
          rows: [], choices, curated: CURATED, catalog: CATALOG,
          selectedEngine: selected === null ? null : agentName(selected.entry),
          selectedEngineId: selected === null ? null : selected.entry,
          selectedCatalogTier: selected === null ? null : selected.catalogTier,
          empty: phase === "empty", guide, finished, primaryAction, secondaryAction,
          conversationReady: false, dispatchReady: false,
        };
      };

      return {
        state: derive,
        start() { if (disposed || started) return; started = true; runScan(null); },
        setFocused(focused) {
          if (disposed || !focused || finished || phase === "checking" || probesInFlight > 0) return;
          if (PHASE_GUIDE_STEPS[phase]) { runScan(selectedEntry); return; }
          if (phase === "ready") {
            const selected = engines.find((item) => item.entry === selectedEntry);
            if (selected && needsAttentionState(selected.state)) runScan(selectedEntry);
          }
        },
        reopenSnapshot() { const view = derive(); notify(); return view; },
        reset() {
          if (disposed) return derive();
          operation += 1; finished = false; entering = false; persistenceError = null;
          phase = "stopped"; engines = []; selectedEntry = null; queue = []; started = false;
          const view = derive(); notify(); return view;
        },
        subscribe(listener) {
          if (disposed) return () => {};
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        dispose() {
          if (disposed) return;
          disposed = true; operation += 1; queue = []; clientClosed = true; listeners.clear();
          try { void client.close?.().catch(() => {}); } catch { /* Already gone. */ }
        },
      };
    },
  };
}
