/**
 * Pure mapping from SingleProcessHub snapshots, streamed frame rows and persisted
 * alarms to the Factory Soft presentation state and the PetDock aggregate.
 */
import type { Factory } from "../../../packages/node/src/domain/factory.ts";
import type { ExternalBrainFrame } from "../../../packages/hub/src/external-brain-port.ts";
import type { ForemanAlarm } from "../../../packages/hub/src/foreman-alarms.ts";
import type { ConversationSnapshot } from "../../../packages/hub/src/foreman-conversation.ts";
import type { Bus, WorkerSnapshot } from "../../../packages/hub/src/bus.ts";
import type { PetActivity } from "./components/PetDock";
import type { WorkerProfile } from "./factory-exec";
import {
  attentionFactories,
  createForemanState,
  type ForemanDecision,
  type ForemanFactory,
  type ForemanState,
} from "./foreman-presentation";

export interface ConsoleActivityRow {
  readonly at: string;
  readonly summary: string;
  readonly kind: "text" | "thought" | "tool_call" | "tool_call_update" | "status" | "info";
}

interface PetAggregate {
  readonly mode: "idle" | "working" | "needs-attention";
  readonly label: string;
  readonly count: number;
}

/** The closed driving-engine whitelist mapped to the worker driver it may launch. */
const ENGINE_WORKER_PROFILES: Readonly<Record<string, WorkerProfile>> = {
  omp: "omp",
  codex: "codex",
  claude: "claude",
  dsh: "dsh",
  pi: "pi",
  opencode: "opencode",
};

/** Maps a driving engine id to its worker driver, or null when the engine is not whitelisted. */
export function workerProfileForEngine(engineId: string | null | undefined): WorkerProfile | null {
  if (typeof engineId !== "string" || !Object.hasOwn(ENGINE_WORKER_PROFILES, engineId)) return null;
  return ENGINE_WORKER_PROFILES[engineId] ?? null;
}

const SUPPORTED_DIRECT_ENGINE_LIST = "codex、claude、opencode、dsh、pi、omp";

/** Reports whether an engine id can dispatch directly or needs a team-template fallback. */
export function engineDispatchCapability(engineId: string | null | undefined): {
  readonly supported: boolean;
  readonly notice: string | null;
} {
  if (workerProfileForEngine(engineId) !== null) {
    return { supported: true, notice: null };
  }
  const label =
    typeof engineId === "string" && engineId.trim().length > 0 ? `「${engineId.trim()}」` : "当前引擎";
  return {
    supported: false,
    notice: `${label}暂不支持直接派活；可在「团队分工」配置驱动引擎或 Herdr .md 模板，或切换为支持的引擎（${SUPPORTED_DIRECT_ENGINE_LIST}）。`,
  };
}

/** Local `HH:MM` clock text for timestamps recorded by the console. */
export function formatClockTime(ms: number): string {
  const date = new Date(ms);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function frameActivity(frame: ExternalBrainFrame, at: string): ConsoleActivityRow {
  switch (frame.kind) {
    case "text":
      return { kind: "text", at, summary: frame.text };
    case "thought":
      return { kind: "thought", at, summary: `思考：${frame.text}` };
    case "tool_call":
      return { kind: "tool_call", at, summary: `调用工具：${frame.name}` };
    case "tool_call_update":
      return { kind: "tool_call_update", at, summary: `工具结果：${frame.status}` };
    case "status":
      // `status: "failed"` is an info-only activity row, never a turn failure or alarm.
      return { kind: "status", at, summary: `状态：${frame.status}` };
  }
}

export function alarmDecision(alarm: ForemanAlarm): ForemanDecision {
  return {
    decisionId: alarm.alarmId,
    turnId: "alarm",
    question: alarm.reason,
    options: [{ optionId: "acknowledge", label: "确认已阅" }],
  };
}

export function buildForemanState(input: {
  readonly factories: readonly Factory[];
  readonly conversations: Readonly<Record<string, ConversationSnapshot>>;
  readonly alarms: readonly ForemanAlarm[];
  readonly workingFactoryIds: ReadonlySet<string>;
  readonly activity?: Readonly<Record<string, readonly ConsoleActivityRow[]>>;
  readonly now?: () => number;
}): ForemanState {
  const nowMs = (input.now ?? Date.now)();
  const fallbackAt = formatClockTime(nowMs);

  const mapped: ForemanFactory[] = input.factories.map((factory) => {
    const entries = input.conversations[factory.id]?.entries ?? [];
    const lastHuman = [...entries].reverse().find((entry) => entry.role === "human");
    const lastForeman = [...entries].reverse().find((entry) => entry.role === "foreman");
    const openAlarms = input.alarms
      .filter((alarm) => alarm.acknowledgedAt === null && alarm.factoryId === factory.id)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

    let latestMs = Number.NEGATIVE_INFINITY;
    for (const entry of entries) {
      const ms = Date.parse(entry.occurredAt);
      if (!Number.isNaN(ms) && ms > latestMs) latestMs = ms;
    }
    for (const alarm of input.alarms) {
      if (alarm.factoryId !== factory.id) continue;
      const ms = Date.parse(alarm.createdAt);
      if (!Number.isNaN(ms) && ms > latestMs) latestMs = ms;
    }

    const status = input.workingFactoryIds.has(factory.id)
      ? ({ status: "working", statusText: "运行中" } as const)
      : factory.runState === "sleeping"
        ? ({ status: "sleeping", statusText: "休眠中" } as const)
        : openAlarms.length > 0
          ? ({ status: "waiting", statusText: "待你确认" } as const)
          : ({ status: "waiting", statusText: "待命" } as const);

    return {
      factoryId: factory.id,
      name: factory.name,
      status: status.status,
      statusText: status.statusText,
      updatedAt: Number.isFinite(latestMs) ? formatClockTime(latestMs) : fallbackAt,
      prompt: lastHuman?.text ?? "",
      reply: lastForeman?.text ?? "",
      activity: (input.activity?.[factory.id] ?? []).map(({ at, summary }) => ({ at, summary })),
      decision: openAlarms[0] === undefined ? null : alarmDecision(openAlarms[0]),
    };
  });

  return createForemanState(mapped);
}

/** Terminal worker states aligned with `single-process-hub.ts`. */
export function isTerminalWorkerState(state: string): boolean {
  const normalized = state.toLowerCase();
  return normalized === "finished" || normalized === "exited" || normalized === "closed";
}

export function workerActivityFor(workers: readonly WorkerSnapshot[]): { active: number } {
  const active = workers.filter((worker) => !isTerminalWorkerState(worker.state)).length;
  return { active };
}

export function petAggregate(
  state: ForemanState,
  working: boolean,
  activeWorkers = 0,
): PetAggregate {
  const count = attentionFactories(state).length;
  if (count > 0) return { mode: "needs-attention", label: `待我处理 · ${count}`, count };
  return petActivityFor(0, working, activeWorkers);
}

export function petActivityFor(
  openAlarmCount: number,
  working: boolean,
  activeWorkers = 0,
): PetAggregate {
  if (openAlarmCount > 0) {
    return { mode: "needs-attention", label: `待我处理 · ${openAlarmCount}`, count: openAlarmCount };
  }
  if (working || activeWorkers > 0) return { mode: "working", label: "运行中", count: 0 };
  return { mode: "idle", label: "待命", count: 0 };
}

/** The slice of the Hub the Pet aggregate watches. */
interface PetActivityHub {
  readonly bus: Pick<Bus, "onAny">;
  listAlarms(): readonly ForemanAlarm[];
  turnActive(): boolean;
  listFactories(): readonly Factory[];
  listWorkers?(request: { readonly factoryId: string }): Promise<
    | { readonly ok: true; readonly value: { readonly workers: readonly WorkerSnapshot[] } }
    | { readonly ok: false }
  >;
  pendingDecisionCounts?(): { readonly outboxL2: number; readonly mstarView: number };
  subscribeSceneEvents?(listener: (event: unknown) => void): () => void;
}

const PET_REFRESH_MS = 1500;
const PET_IDLE_REFRESH_MS = 15_000;

/**
 * Keeps the Pet aggregate current without fanning out `listWorkers` per streamed frame:
 * refresh on mount, on worker/alarm/turn events, and on the interval only while workers are
 * active (at most every 15 s when idle), skipping a refresh while one is in flight.
 */
export function watchPetActivity(
  hub: PetActivityHub,
  publishActivity: (activity: PetActivity) => void,
): () => void {
  let activeWorkers = 0;
  let lastPublished: PetActivity | null = null;
  let refreshing = false;
  let stopped = false;
  let lastRefreshAt = Date.now();

  const publish = (): void => {
    const openAlarms = hub.listAlarms().filter((alarm) => alarm.acknowledgedAt === null).length;
    const pending = hub.pendingDecisionCounts?.() ?? { outboxL2: 0, mstarView: 0 };
    const next: PetActivity = {
      ...petActivityFor(openAlarms + pending.outboxL2 + pending.mstarView, hub.turnActive(), activeWorkers),
      activeWorkers,
    };
    if (
      lastPublished !== null &&
      lastPublished.mode === next.mode &&
      lastPublished.count === next.count &&
      lastPublished.label === next.label &&
      lastPublished.activeWorkers === next.activeWorkers
    ) {
      return;
    }
    lastPublished = next;
    publishActivity(next);
  };

  const refresh = async (): Promise<void> => {
    if (stopped || refreshing) return;
    const listWorkers = hub.listWorkers;
    if (listWorkers === undefined) {
      publish();
      return;
    }
    refreshing = true;
    lastRefreshAt = Date.now();
    try {
      const results = await Promise.all(
        hub.listFactories().map((factory) => listWorkers({ factoryId: factory.id })),
      );
      if (stopped) return;
      activeWorkers = results.reduce(
        (sum, result) => (result.ok ? sum + workerActivityFor(result.value.workers).active : sum),
        0,
      );
    } finally {
      refreshing = false;
    }
    if (!stopped) publish();
  };

  publish();
  void refresh();
  const off = hub.bus.onAny((event) => {
    if (event.type === "foreman.worker" || event.type === "foreman.alarm" || event.type === "foreman.turn") {
      publish();
      void refresh();
      return;
    }
    if (event.type === "foreman.frame" || event.type === "foreman.episode") publish();
  });
  const offScene = hub.subscribeSceneEvents?.(() => publish()) ?? null;
  const timer = setInterval(() => {
    if (activeWorkers > 0) void refresh();
    else if (Date.now() - lastRefreshAt >= PET_IDLE_REFRESH_MS) void refresh();
  }, PET_REFRESH_MS);
  return () => {
    stopped = true;
    off();
    offScene?.();
    clearInterval(timer);
  };
}

/** Calm Chinese copy for a factory-exec refusal code; never echoes paths, stderr or raw codes. */
export function factoryRefusalText(code: string): string {
  switch (code) {
    case "INVALID_INPUT":
      return "输入内容无效，请检查后重试";
    case "REPO_NOT_ATTACHED":
      return "仓库尚未挂载，请先挂载仓库";
    case "REPO_INVALID":
      return "无法挂载：不是 Git 仓库根目录";
    case "GITIGNORE_MISSING_MSTAR":
      return "无法继续：请先在 .gitignore 中忽略 .mstar/";
    case "PATH_OUTSIDE_ANCHOR":
      return "路径不在允许的工作区内";
    case "WORKTREE_NOT_OWNED":
      return "该工作树不属于当前工厂，操作已取消";
    case "WORKTREE_EXISTS":
      return "该工作树已存在，请直接打开";
    case "WORKTREE_REMOVE_FAILED":
      return "暂时无法回收工作树，请稍后重试";
    case "HC_NOT_INSTALLED":
      return "未检测到 hc，请先安装后重试";
    case "HC_VERSION_UNSUPPORTED":
      return "当前 hc 版本过低，请升级后重试";
    case "HC_UNAVAILABLE":
      return "hc 服务暂不可用，请稍后重试";
    case "LABEL_INVALID":
      return "Worker 标签不符合规范，操作已取消";
    case "LABEL_MISMATCH":
      return "Worker 标签已变化，为保护现场未执行该操作";
    case "WORKER_PROFILE_UNSUPPORTED":
      return "不支持该 Worker 驱动配置";
    case "WORKER_NOT_FOUND":
      return "该 Worker 已不存在，请刷新列表";
    case "OUTPUT_TRUNCATED":
      return "输出超出长度限制，请缩小范围后重试";
    case "BASE_HEAD_CHANGED":
      return "分支基点已变化，请先确认差异";
    default:
      return "操作未完成，请稍后重试";
  }
}
