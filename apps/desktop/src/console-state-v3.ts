/**
 * Pure Track V3 presentation state, assistant metadata persistence, and honest
 * projections aligned with the locked `hub-canvas-p2.html@p2` prototype.
 *
 * Zero fake percentages, zero guessed ETAs, zero fabricated costs, and zero
 * preselected L2 decision options.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "fs/promises";
import type { CanvasSurfaceRecord } from "../../../packages/hub/src/canvas-surfaces.ts";
import type { Factory } from "../../../packages/node/src/domain/factory.ts";
import type { WorkerSnapshot } from "../../../packages/hub/src/bus.ts";
import type { ForemanAlarm } from "../../../packages/hub/src/foreman-alarms.ts";
import type { ConversationSnapshot } from "../../../packages/hub/src/foreman-conversation.ts";
import type { HandoffHeaderRecord } from "../../../packages/hub/src/handoff-header.ts";
import type { SceneDecisionIR } from "./components/scene-ir-contract";
import { appDataPaths } from "./app-data";
import { formatClockTime, isTerminalWorkerState } from "./console-state";
import type {
  LeafRoleOverride,
  MindcoreNodeSnapshot,
  RoleCardConfig,
  WorkTemplateSnapshot,
} from "./console-state-ports";
import {
  parseOpenUIReply,
  type OpenUIBoardOutcome,
  type OpenUIFallbackOutcome,
} from "./openui/parser";

export const DEFAULT_ASSISTANT_NAME = "小星";
export const MAX_ASSISTANT_NAME_LENGTH = 12;

export const HARNESS_ENGINE_OPTIONS = [
  "OMP (oh-my-pi)",
  "Codex",
  "Claude Code",
  "DSH",
] as const;

export type HarnessEngineOption = (typeof HARNESS_ENGINE_OPTIONS)[number];

export const MODEL_OPTIONS_BY_ENGINE: Readonly<Record<HarnessEngineOption, readonly string[]>> = {
  "OMP (oh-my-pi)": ["default-high", "reasoning-pro", "fast-draft"],
  Codex: ["gpt-5-codex", "codex-mini", "default"],
  "Claude Code": ["claude-sonnet-4", "claude-opus-4", "default"],
  DSH: ["dsh-default", "dsh-fast"],
};

export interface TaskRoutingRow {
  readonly task: string;
  readonly target: string;
}

export const TASK_ROUTING_ROWS: readonly TaskRoutingRow[] = [
  { task: "小修", target: "专家" },
  { task: "标准功能", target: "研发 + 管理" },
  { task: "大型迭代", target: "研发 + 管理" },
  { task: "调研与审计", target: "管理" },
];

const DEFAULT_ROLE_CARDS: readonly RoleCardConfig[] = [
  {
    id: "foreman",
    title: "Foreman（工厂总管）",
    badge: "全局调度",
    harness: "OMP (oh-my-pi)",
    model: "default-high",
    note: "常驻统筹单一项目的多个并发任务与汇报收敛。",
  },
  {
    id: "pm",
    title: "研发（pm · 交付主线）",
    badge: "标准交付",
    harness: "OMP (oh-my-pi)",
    model: "default-high",
    note: "已安装 MStar Harness 插件，研发内部子角色默认由该引擎插件自动编排。",
  },
  {
    id: "mgr",
    title: "管理（mgr · 验证与巡检）",
    badge: "独立核验",
    harness: "Claude Code",
    model: "claude-sonnet-4",
    note: "负责独立验真、审计、调研与质量巡检，内部席位默认由插件编排。",
  },
  {
    id: "drt",
    title: "专家（drt · 专项直达与角色覆写）",
    badge: "专项直达",
    harness: "Codex",
    model: "gpt-5-codex",
    note: "处理小修、独立评审与定向专项单元。",
  },
];

const DEFAULT_LEAF_ROLES: readonly LeafRoleOverride[] = [
  { role: "architect", zh: "架构", mode: "plugin", harness: "OMP (oh-my-pi)", model: "reasoning-pro" },
  { role: "prototyper", zh: "原型", mode: "plugin", harness: "OMP (oh-my-pi)", model: "default-high" },
  { role: "verifier", zh: "验真", mode: "plugin", harness: "OMP (oh-my-pi)", model: "default-high" },
  { role: "code-reviewer", zh: "代码审查", mode: "plugin", harness: "Claude Code", model: "claude-sonnet-4" },
  { role: "fullstack-dev", zh: "全栈主线", mode: "plugin", harness: "OMP (oh-my-pi)", model: "reasoning-pro" },
  { role: "fullstack-dev-2", zh: "全栈并行", mode: "plugin", harness: "Codex", model: "gpt-5-codex" },
  { role: "frontend-dev", zh: "前端", mode: "plugin", harness: "DSH", model: "dsh-default" },
  { role: "qc-specialist", zh: "质量审查", mode: "plugin", harness: "OMP (oh-my-pi)", model: "default-high" },
  { role: "qc-specialist-2", zh: "安全审查", mode: "plugin", harness: "Codex", model: "gpt-5-codex" },
  { role: "ops-engineer", zh: "运维", mode: "plugin", harness: "Codex", model: "gpt-5-codex" },
  { role: "writing-specialist", zh: "文档", mode: "plugin", harness: "Claude Code", model: "claude-sonnet-4" },
  { role: "research", zh: "调研", mode: "plugin", harness: "Claude Code", model: "claude-sonnet-4" },
];

export function defaultRoleCards(): readonly RoleCardConfig[] {
  return DEFAULT_ROLE_CARDS.map((card) => ({ ...card }));
}

export function defaultLeafRoleOverrides(): readonly LeafRoleOverride[] {
  return DEFAULT_LEAF_ROLES.map((role) => ({ ...role }));
}

export function countLeafRoleOverrides(roles: readonly LeafRoleOverride[]): number {
  return roles.filter((item) => item.mode === "override").length;
}

export function createDefaultWorkTemplateSnapshot(): WorkTemplateSnapshot {
  return {
    roleCards: defaultRoleCards(),
    leafRoles: defaultLeafRoleOverrides(),
    importedFiles: [],
    dirtyCount: 0,
  };
}

/** Trims input, rejects empty strings, and clamps to `MAX_ASSISTANT_NAME_LENGTH`. */
export function normalizeAssistantName(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const clamped = trimmed.slice(0, MAX_ASSISTANT_NAME_LENGTH).trim();
  return clamped.length === 0 ? null : clamped;
}

/**
 * Filesystem seam for `assistant-meta.json`, mirroring `preferences.ts` so headless
 * `nsh test` can inject an in-memory implementation without granting host FS roots.
 */
export interface AssistantMetaIo {
  mkdir(path: string, options: { readonly recursive: boolean }): Promise<void>;
  readFile(path: string, encoding: "utf8"): Promise<string>;
  writeFile(path: string, data: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  unlink(path: string): Promise<void>;
}

const NSH_ASSISTANT_META_IO: AssistantMetaIo = {
  mkdir: (path, options) => mkdir(path, options),
  readFile: (path, encoding) => readFile(path, encoding),
  writeFile: (path, data) => writeFile(path, data),
  rename: (from, to) => rename(from, to),
  unlink: (path) => unlink(path),
};

interface StoredAssistantMeta {
  readonly assistantName: string;
}

function assistantMetaPath(dataDir: string | null): { readonly dir: string; readonly file: string } | null {
  const paths = appDataPaths(dataDir);
  if (paths === null) return null;
  return { dir: paths.dataDir, file: `${paths.dataDir}/assistant-meta.json` };
}

function parseAssistantMeta(value: unknown): StoredAssistantMeta | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as { assistantName?: unknown };
  if (typeof record.assistantName !== "string") return null;
  const normalized = normalizeAssistantName(record.assistantName);
  return normalized === null ? null : { assistantName: normalized };
}

/** Reads the persisted assistant name, falling back to `DEFAULT_ASSISTANT_NAME` on error or absence. */
export async function readAssistantName(
  dataDir: string | null,
  io: AssistantMetaIo = NSH_ASSISTANT_META_IO,
): Promise<string> {
  const location = assistantMetaPath(dataDir);
  if (location === null) return DEFAULT_ASSISTANT_NAME;
  try {
    const raw = await io.readFile(location.file, "utf8");
    const parsed = parseAssistantMeta(JSON.parse(raw));
    return parsed === null ? DEFAULT_ASSISTANT_NAME : parsed.assistantName;
  } catch {
    return DEFAULT_ASSISTANT_NAME;
  }
}

/** Atomically writes `${dataDir}/assistant-meta.json` via sibling temp file and rename. */
export async function writeAssistantName(
  dataDir: string | null,
  rawName: string,
  io: AssistantMetaIo = NSH_ASSISTANT_META_IO,
): Promise<boolean> {
  const location = assistantMetaPath(dataDir);
  const normalized = normalizeAssistantName(rawName);
  if (location === null || normalized === null) return false;
  const temporary = `${location.file}.${randomUUID()}.tmp`;
  const payload: StoredAssistantMeta = { assistantName: normalized };
  try {
    await io.mkdir(location.dir, { recursive: true });
    await io.writeFile(temporary, `${JSON.stringify(payload, null, 2)}\n`);
    await io.rename(temporary, location.file);
    return true;
  } catch {
    try {
      await io.unlink(temporary);
    } catch {
      // Temp file may not exist when mkdir or writeFile failed.
    }
    return false;
  }
}

export type CanvasNodeStatus = "running" | "attention" | "blocked" | "done";

export interface CanvasNodeItem {
  readonly id: string;
  readonly factoryId: string;
  readonly parentId: string | null;
  readonly kind: "orche" | "worker";
  readonly roleLabel: string;
  readonly title: string;
  readonly addr: string;
  readonly harness: string;
  readonly model: string;
  readonly worktree: string;
  readonly status: CanvasNodeStatus;
  readonly statusText: string;
  readonly elapsed: string;
  readonly createdMs?: number | null;
  readonly hetero: boolean;
  readonly brief: string;
  readonly l2CardId: string | null;
  readonly hasMStarView: boolean;
  readonly mstarViewLabel: string | null;
  readonly previewUrl?: string;
  readonly files: readonly string[];
  readonly snippet: string;
  readonly diff: string;
}

export interface CanvasLaneItem {
  readonly id: string;
  readonly orche: CanvasNodeItem;
  readonly workers: readonly CanvasNodeItem[];
}

export interface FactoryClusterItem {
  readonly id: string;
  readonly name: string;
  readonly repoLabel: string;
  readonly featured: boolean;
  readonly status: CanvasNodeStatus;
  readonly statusText: string;
  readonly mind: MindcoreNodeSnapshot;
  readonly lanes: readonly CanvasLaneItem[];
  readonly pendingL2Count: number;
  readonly activeWorkerCount: number;
  readonly hasOpenAlarm: boolean;
}

export interface HubGateEventLine {
  readonly id: string;
  readonly at: string;
  readonly text: string;
  readonly zeroToken: true;
}

export interface HubL1BriefMessage {
  readonly id: string;
  readonly at: string;
  readonly sortAtMs?: number;
  readonly sender: string;
  readonly text: string;
  readonly factoryId: string | null;
  readonly targetNodeId: string | null;
}

export interface HubUserMessage {
  readonly id: string;
  readonly at: string;
  readonly sortAtMs?: number;
  readonly text: string;
  readonly factoryId: string | null;
}

export interface L2DecisionOption {
  readonly id: string;
  readonly label: string;
  readonly detail: string;
}

export interface L2DecisionCardItem {
  readonly id: string;
  readonly factoryId: string;
  readonly nodeId: string;
  readonly shortLabel: string;
  readonly tone: "attention" | "blocked";
  readonly badge: string;
  readonly title: string;
  readonly action: string;
  readonly target: string;
  readonly scope: string;
  readonly risk: string;
  readonly reversible: string;
  readonly options: readonly L2DecisionOption[];
  readonly selectedOptionId: string | null;
  readonly resolvedOptionId: string | null;
  readonly resolvedAt: string | null;
  readonly sortAtMs?: number;
  readonly rawReason?: string;
  readonly synced?: boolean;
  readonly syncNote?: string | null;
  readonly bundle?: string;
  readonly decisionKey?: string;
  readonly revision?: string | number;
  readonly source?: "outbox" | "alarm" | "mstar_view";
  readonly targetAlias?: string;
}

export interface ContextSegmentSummary {
  readonly index: 1 | 2 | 3 | 4;
  readonly title: string;
  readonly badge: string;
  readonly badgeTone: "done" | "running" | "neutral";
  readonly body: string;
  readonly bytes: number | null;
}

export interface PetBubbleState {
  readonly badgeCount: number;
  readonly badgeTone: "zero" | "attention" | "blocked";
  readonly bubbleText: string;
  readonly bubbleMeta: string;
  readonly bubbleTone: "calm" | "urgent" | "blocked";
  readonly captionText: string;
}

/** Honest elapsed clock (`MM:SS` or `HH:MM:SS`); never returns an ETA or percentage. */
export function formatElapsed(startMs: number, nowMs: number): string {
  if (!Number.isFinite(startMs) || !Number.isFinite(nowMs) || nowMs < startMs) {
    return "00:00";
  }
  const totalSeconds = Math.floor((nowMs - startMs) / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  if (hours > 0) {
    return `${String(hours).padStart(2, "0")}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

/** Clamps canvas zoom between `0.5` and `1.5`, rounded to one decimal place. */
export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  const clamped = Math.min(1.5, Math.max(0.5, zoom));
  return Math.round(clamped * 10) / 10;
}

/** Appends ` (${addr})` only when `addr` is non-empty and not already present in `title`. */
export function formatNodeHeading(title: string, addr: string): string {
  const trimmedTitle = title.trim();
  const trimmedAddr = addr.trim();
  if (trimmedAddr.length === 0 || trimmedTitle.includes(trimmedAddr)) {
    return trimmedTitle;
  }
  return `${trimmedTitle} (${trimmedAddr})`;
}

function workerNodeStatus(state: string): { status: CanvasNodeStatus; statusText: string } {
  const normalized = state.toLowerCase();
  if (normalized === "blocked" || normalized === "failed" || normalized === "error") {
    return { status: "blocked", statusText: "阻塞" };
  }
  if (normalized === "waiting" || normalized === "attention" || normalized === "paused") {
    return { status: "attention", statusText: "待确认" };
  }
  if (isTerminalWorkerState(normalized)) {
    return { status: "done", statusText: "已结束" };
  }
  return { status: "running", statusText: "运行中" };
}

function isActiveWorkerState(state: string): boolean {
  return !isTerminalWorkerState(state);
}

function isOrcheWorker(worker: WorkerSnapshot): boolean {
  const role = worker.labels.role?.toLowerCase() ?? "";
  const parent = worker.labels.parent ?? "";
  return parent.length === 0 || role === "orche" || role === "pm" || role === "mgr" || role === "drt";
}

function defaultMindSnapshot(factoryId: string, liveConnected: boolean): MindcoreNodeSnapshot {
  return {
    id: `mind:${factoryId}`,
    factoryId,
    label: `Mindcore · factory:${factoryId}`,
    rev: 0,
    cognitionCount: 0,
    cognitionNotes: [],
    candidates: [],
    liveConnected,
  };
}

export interface CanvasNodeRealDetails {
  readonly createdMs?: number | null;
  readonly files?: readonly string[];
  readonly snippet?: string;
  readonly diff?: string;
  readonly hasMStarView?: boolean;
  readonly previewUrl?: string;
}

function projectWorkerNode(
  factoryId: string,
  worker: WorkerSnapshot,
  kind: "orche" | "worker",
  parentId: string | null,
  parentHarness: string | null,
  startedAtMs: number | undefined,
  nowMs: number,
  latestAlarmId: string | null,
  details?: CanvasNodeRealDetails,
): CanvasNodeItem {
  const { status, statusText } = workerNodeStatus(worker.state);
  const roleLabel = worker.labels.role ?? (kind === "orche" ? "调度" : "执行");
  const title = worker.name ?? worker.address;
  const harness = worker.labels.harness ?? worker.labels.engine ?? "未声明";
  const model = worker.labels.model ?? "默认";
  const worktree = worker.labels.worktree ?? worker.labels.branch ?? "未标注";
  const elapsedStart = details?.createdMs ?? startedAtMs;
  const elapsed = elapsedStart !== undefined && elapsedStart !== null && Number.isFinite(elapsedStart)
    ? formatElapsed(elapsedStart, nowMs)
    : "—";
  const hetero = parentHarness !== null && harness !== "未声明" && parentHarness !== "未声明" && harness !== parentHarness;
  const brief = worker.labels.summary ?? (
    status === "blocked"
      ? `节点 ${title} 当前处于阻塞状态，请接管或查看告警。`
      : `节点 ${title} 状态：${statusText}。`
  );

  return {
    id: `${factoryId}:${worker.address}`,
    factoryId,
    parentId,
    kind,
    roleLabel,
    title,
    addr: worker.address,
    harness,
    model,
    worktree,
    status,
    statusText,
    elapsed,
    createdMs: typeof elapsedStart === "number" && Number.isFinite(elapsedStart) ? elapsedStart : null,
    hetero,
    brief,
    l2CardId: latestAlarmId,
    hasMStarView: details?.hasMStarView ?? false,
    mstarViewLabel: null,
    previewUrl: details?.previewUrl,
    files: details?.files !== undefined ? [...details.files] : [],
    snippet: details?.snippet ?? "",
    diff: details?.diff ?? "",
  };
}

export interface ProjectFactoryClustersInput {
  readonly factories: readonly Factory[];
  readonly conversations: Readonly<Record<string, ConversationSnapshot>>;
  readonly alarms: readonly ForemanAlarm[];
  readonly workingFactoryIds: ReadonlySet<string>;
  readonly workersByFactory?: Readonly<Record<string, readonly WorkerSnapshot[]>>;
  readonly mindsByFactory?: Readonly<Record<string, MindcoreNodeSnapshot>>;
  readonly repoLabelsByFactory?: Readonly<Record<string, string>>;
  readonly workerStartedAtMs?: Readonly<Record<string, number>>;
  readonly workerDetailsByAddress?: Readonly<Record<string, CanvasNodeRealDetails>>;
  readonly isMindLive?: (factoryId: string) => boolean;
  readonly nowMs?: number;
}

/** Projects real Hub entities into canvas clusters with zero fabricated metrics. */
export function projectFactoryClusters(
  input: ProjectFactoryClustersInput,
): readonly FactoryClusterItem[] {
  const nowMs = input.nowMs ?? Date.now();

  return input.factories.map((factory, index) => {
    const openAlarms = input.alarms
      .filter((alarm) => alarm.acknowledgedAt === null && alarm.factoryId === factory.id)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    const latestAlarmId = openAlarms[0]?.alarmId ?? null;
    const workers = input.workersByFactory?.[factory.id] ?? [];
    const activeWorkerCount = workers.filter((worker) => isActiveWorkerState(worker.state)).length;
    const liveConnected = input.isMindLive?.(factory.id) ?? input.mindsByFactory?.[factory.id]?.liveConnected ?? false;
    const rawMind = input.mindsByFactory?.[factory.id];
    const mind: MindcoreNodeSnapshot = rawMind === undefined
      ? defaultMindSnapshot(factory.id, liveConnected)
      : { ...rawMind, liveConnected };

    const orcheWorkers: WorkerSnapshot[] = [];
    const childWorkers: WorkerSnapshot[] = [];
    for (const worker of workers) {
      if (isOrcheWorker(worker)) orcheWorkers.push(worker);
      else childWorkers.push(worker);
    }

    const orcheByAddr = new Map<string, CanvasNodeItem>();
    const laneWorkers = new Map<string, CanvasNodeItem[]>();

    for (const worker of orcheWorkers) {
      const node = projectWorkerNode(
        factory.id,
        worker,
        "orche",
        mind.id,
        null,
        input.workerStartedAtMs?.[worker.address],
        nowMs,
        latestAlarmId,
        input.workerDetailsByAddress?.[worker.address],
      );
      orcheByAddr.set(worker.address, node);
      laneWorkers.set(worker.address, []);
    }

    const orphanWorkers: WorkerSnapshot[] = [];
    for (const worker of childWorkers) {
      const parentAddr = worker.labels.parent ?? "";
      const parentNode = orcheByAddr.get(parentAddr);
      if (parentNode !== undefined) {
        const node = projectWorkerNode(
          factory.id,
          worker,
          "worker",
          parentNode.id,
          parentNode.harness,
          input.workerStartedAtMs?.[worker.address],
          nowMs,
          null,
          input.workerDetailsByAddress?.[worker.address],
        );
        laneWorkers.get(parentAddr)?.push(node);
      } else {
        orphanWorkers.push(worker);
      }
    }

    const lanes: CanvasLaneItem[] = [];
    for (const [addr, orcheNode] of orcheByAddr.entries()) {
      lanes.push({
        id: `${factory.id}:lane:${addr}`,
        orche: orcheNode,
        workers: laneWorkers.get(addr) ?? [],
      });
    }
    for (const orphan of orphanWorkers) {
      const node = projectWorkerNode(
        factory.id,
        orphan,
        "worker",
        mind.id,
        null,
        input.workerStartedAtMs?.[orphan.address],
        nowMs,
        null,
        input.workerDetailsByAddress?.[orphan.address],
      );
      lanes.push({
        id: `${factory.id}:lane:${orphan.address}`,
        orche: node,
        workers: [],
      });
    }

    const hasBlockedNode = lanes.some(
      (lane) => lane.orche.status === "blocked" || lane.workers.some((worker) => worker.status === "blocked"),
    );
    const isWorking = input.workingFactoryIds.has(factory.id) || activeWorkerCount > 0;
    const status: CanvasNodeStatus = hasBlockedNode
      ? "blocked"
      : openAlarms.length > 0
        ? "attention"
        : isWorking
          ? "running"
          : "done";
    const statusText = status === "blocked"
      ? "存在阻塞"
      : status === "attention"
        ? "待确认"
        : status === "running"
          ? "运行中"
          : "待命";

    return {
      id: factory.id,
      name: factory.name,
      repoLabel: input.repoLabelsByFactory?.[factory.id] ?? "未挂载仓库",
      featured: index === 0,
      status,
      statusText,
      mind,
      lanes,
      pendingL2Count: openAlarms.length,
      activeWorkerCount,
      hasOpenAlarm: openAlarms.length > 0,
    };
  });
}

function isBlockedAlarmReason(reason: string): boolean {
  const lower = reason.toLowerCase();
  return lower.includes("block") || reason.includes("阻塞") || reason.includes("越界") || reason.includes("拒绝");
}

export interface L2ResolvedRecord {
  readonly optionId: string;
  readonly resolvedAt: string;
  readonly synced?: boolean;
  readonly syncNote?: string | null;
  readonly bundle?: string;
  readonly decisionKey?: string;
  readonly revision?: string | number;
}

/**
 * Projects factory alarms into 5-field L2 decision cards.
 * - Global alarms (`factoryId === null`) are excluded so they render exclusively
 *   in the top `global-alarm` banner with no duplicate card.
 * - Alarms resolved in the current session remain visible with their confirmation
 *   banner and honest sync status.
 * - Strictly enforces ZERO preselection: `selectedOptionId` stays `null` until
 *   explicitly chosen by the user.
 */
export function projectL2Cards(
  alarms: readonly ForemanAlarm[],
  selections: Readonly<Record<string, string | null>> = {},
  resolved: Readonly<Record<string, L2ResolvedRecord>> = {},
  factoriesById: Readonly<Record<string, Factory>> = {},
): readonly L2DecisionCardItem[] {
  return alarms
    .filter(
      (alarm) =>
        alarm.factoryId !== null &&
        (alarm.acknowledgedAt === null || resolved[alarm.alarmId] !== undefined),
    )
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .map((alarm) => {
      const factoryId = alarm.factoryId!;
      const factoryName = factoriesById[factoryId]?.name ?? factoryId;
      const blocked = isBlockedAlarmReason(alarm.reason);
      const tone: "attention" | "blocked" = blocked ? "blocked" : "attention";
      const options: readonly L2DecisionOption[] = [
        {
          id: "acknowledge",
          label: "确认已知悉并继续观察",
          detail: "记录本次已知悉，不自动触发写入或重试动作",
        },
        {
          id: "hold-takeover",
          label: "暂缓并等待人工接管处理",
          detail: "保持现场不动，稍后由你检查并裁定后续操作",
        },
      ];
      const requestedSelection = selections[alarm.alarmId] ?? null;
      const selectedOptionId = requestedSelection !== null && options.some((opt) => opt.id === requestedSelection)
        ? requestedSelection
        : null;
      const resolvedEntry = resolved[alarm.alarmId];
      const resolvedOptionId = resolvedEntry !== undefined && options.some((opt) => opt.id === resolvedEntry.optionId)
        ? resolvedEntry.optionId
        : null;
      const shortLabel = blocked ? "卡住了，等你拿主意" : "有一件事等你拿主意";

      return {
        id: alarm.alarmId,
        factoryId,
        nodeId: factoryId,
        shortLabel,
        tone,
        badge: blocked ? "L2 待拍板 · 阻塞升级" : "L2 待拍板 · 告警确认",
        title: `${factoryName}：有一件事等你拿主意`,
        action: "确认如何处理该工厂告警",
        target: factoryName,
        scope: `告警编号 ${alarm.alarmId} · 不自动修改仓库文件`,
        risk: blocked
          ? "若未核查阻塞原因就继续运行，可能导致后续任务再次受阻"
          : "确认已知悉仅关闭提醒，不会自动执行修复动作",
        reversible: "可随时重新查看记录并在 Herdr 中接管现场",
        options,
        selectedOptionId,
        resolvedOptionId,
        resolvedAt: resolvedOptionId !== null ? (resolvedEntry?.resolvedAt ?? null) : null,
        sortAtMs: Date.parse(alarm.createdAt),
        rawReason: alarm.reason,
        synced: resolvedOptionId !== null ? resolvedEntry?.synced === true : false,
        syncNote: resolvedOptionId !== null ? (resolvedEntry?.syncNote ?? null) : null,
      };
    });
}

/**
 * Unified L2 projection merging factory `alarms` and hub `sceneDecisions` by `id`.
 * Alarm cards keep their existing projection (`source: "alarm"`); scene decision
 * cards preserve `source`/`targetAlias`/`options` without fabricating `bundleId`/`prRef`.
 * Strictly zero preselection: `selectedOptionId` is null unless explicitly chosen.
 */
export function projectUnifiedL2Cards(
  alarms: readonly ForemanAlarm[],
  sceneDecisions: readonly SceneDecisionIR[] = [],
  selections: Readonly<Record<string, string | null>> = {},
  resolved: Readonly<Record<string, L2ResolvedRecord>> = {},
  factoriesById: Readonly<Record<string, Factory>> = {},
): readonly L2DecisionCardItem[] {
  const alarmCards: L2DecisionCardItem[] = projectL2Cards(alarms, selections, resolved, factoriesById).map(
    (card) => ({ ...card, source: "alarm" }),
  );
  const seen = new Set(alarmCards.map((card) => card.id));
  const decisionCards: L2DecisionCardItem[] = [];

  for (const decision of sceneDecisions) {
    if (seen.has(decision.id)) continue;
    seen.add(decision.id);

    const factoryId = decision.factoryId ?? "";
    const factoryName =
      (factoryId !== "" ? factoriesById[factoryId]?.name ?? factoryId : null) ??
      decision.targetAlias ??
      "待拍板事项";
    const options: readonly L2DecisionOption[] = decision.options.map((option) => ({
      id: option.id,
      label: option.label,
      detail: option.impactSummary ?? "",
    }));
    const requestedSelection = selections[decision.id] ?? null;
    const selectedOptionId =
      requestedSelection !== null && options.some((opt) => opt.id === requestedSelection)
        ? requestedSelection
        : null;
    const resolvedEntry = resolved[decision.id];
    const resolvedOptionId =
      resolvedEntry !== undefined && options.some((opt) => opt.id === resolvedEntry.optionId)
        ? resolvedEntry.optionId
        : null;
    const badge =
      decision.source === "outbox"
        ? "L2 待拍板 · Orche 请示"
        : decision.source === "mstar_view"
          ? "L2 待拍板 · 提案确认"
          : decision.source === "alarm"
            ? "L2 待拍板 · 告警确认"
            : "L2 待拍板";

    decisionCards.push({
      id: decision.id,
      factoryId,
      nodeId: decision.actorId ?? factoryId,
      shortLabel: "等你拍板",
      tone: "attention",
      badge,
      title: decision.title,
      action: decision.summary || "确认拍板选项并回流给目标工头",
      target: decision.targetAlias !== undefined ? `@${decision.targetAlias}` : factoryName,
      scope:
        decision.actorId !== undefined
          ? `来源 ${decision.source ?? "场景"} · 关联执行体 ${decision.actorId}`
          : `来源 ${decision.source ?? "场景"}`,
      risk: "拍板结果将发送给目标 Orche 执行；未收到回执前不代表已生效",
      reversible: "收到确认回执前可重新选择或取消",
      options,
      selectedOptionId,
      resolvedOptionId,
      resolvedAt: resolvedOptionId !== null ? (resolvedEntry?.resolvedAt ?? null) : null,
      sortAtMs: decision.createdMs,
      synced: resolvedOptionId !== null ? resolvedEntry?.synced === true : false,
      syncNote: resolvedOptionId !== null ? (resolvedEntry?.syncNote ?? null) : null,
      ...(decision.source !== undefined ? { source: decision.source } : {}),
      ...(decision.targetAlias !== undefined ? { targetAlias: decision.targetAlias } : {}),
      ...(decision.key !== undefined ? { decisionKey: decision.key } : {}),
      ...(decision.revision !== undefined ? { revision: decision.revision } : {}),
    });
  }

  return [...alarmCards, ...decisionCards].sort(
    (a, b) => (b.sortAtMs ?? 0) - (a.sortAtMs ?? 0),
  );
}

export interface ProjectContextSegmentsInput {
  readonly handoffHeader: HandoffHeaderRecord | null;
  readonly pendingL2Count: number;
  readonly pendingCandidateCount: number;
  readonly mindLabel?: string;
  readonly mindRev?: number;
  readonly cognitionCount?: number;
  readonly recentTurnCount?: number;
  readonly inboxDeltaCount?: number;
  readonly assistantName?: string;
}

/** Builds the 4-segment context summary using real `handoffHeader` bytes when available. */
export function projectContextSegments(
  input: ProjectContextSegmentsInput,
): readonly [
  ContextSegmentSummary,
  ContextSegmentSummary,
  ContextSegmentSummary,
  ContextSegmentSummary,
] {
  const name = normalizeAssistantName(input.assistantName ?? "") ?? DEFAULT_ASSISTANT_NAME;
  const header = input.handoffHeader;
  const mindSummary = input.mindLabel !== undefined
    ? `${input.mindLabel}@rev${input.mindRev ?? 0}（生效判断 ${input.cognitionCount ?? 0} 条）`
    : "尚未绑定项目心智快照";

  const segment1: ContextSegmentSummary = {
    index: 1,
    title: "① 系统提示与工具（段内冻结）",
    badge: "静态可缓存",
    badgeTone: "done",
    body: `${name} 身份约束、L0/L1/L2 汇报门控、工作安排模板摘要与工具定义；同一段对话内保持冻结。`,
    bytes: null,
  };

  const segment2: ContextSegmentSummary = header !== null
    ? {
        index: 2,
        title: "② 交接头（0.6E 后台异步更新）",
        badge: `rev ${header.revision} · ${header.bytes} B`,
        badgeTone: "running",
        body: `最近更新：${header.updatedAt} · 待拍板 L2 ${input.pendingL2Count} 项 · 待归并候选 ${input.pendingCandidateCount} 条 · ${mindSummary}\n${header.headerText}`,
        bytes: header.bytes,
      }
    : {
        index: 2,
        title: "② 交接头（0.6E 后台异步更新）",
        badge: "尚未生成",
        badgeTone: "neutral",
        body: `尚未生成交接头，等待达到 0.6E 阈值后后台异步整理。待拍板 L2 ${input.pendingL2Count} 项 · 待归并候选 ${input.pendingCandidateCount} 条 · ${mindSummary}`,
        bytes: 0,
      };

  const segment3: ContextSegmentSummary = {
    index: 3,
    title: "③ 最近轮次（换段完整保留）",
    badge: input.recentTurnCount !== undefined ? `${input.recentTurnCount} 轮原文` : "原文窗口",
    badgeTone: "neutral",
    body: "保留最近完整交互与已拍板的 owner-decisions.md 记录原文。",
    bytes: null,
  };

  const segment4: ContextSegmentSummary = {
    index: 4,
    title: "④ 本轮输入（Inbox 事件增量）",
    badge: input.inboxDeltaCount !== undefined ? `增量 ${input.inboxDeltaCount} 条` : "实时游标",
    badgeTone: "neutral",
    body: "来自持久化 hub_inbox 的本轮增量：用户输入原文、L1/L2 事件、零模型门禁合批计数（0 Token）。",
    bytes: null,
  };

  return [segment1, segment2, segment3, segment4];
}

export interface BuildPetBubbleInput {
  readonly assistantName: string;
  readonly pendingL2Cards: readonly L2DecisionCardItem[];
  readonly runningCount: number;
  readonly blockedCount?: number;
}

/** Projects unified assistant/pet badge, caption, and status bubble synced with `assistantName`. */
export function buildPetBubbleState(input: BuildPetBubbleInput): PetBubbleState {
  const name = normalizeAssistantName(input.assistantName) ?? DEFAULT_ASSISTANT_NAME;
  const pending = input.pendingL2Cards.filter((card) => card.resolvedOptionId === null);
  const blockedCount = input.blockedCount ?? 0;

  if (pending.length > 0) {
    const hasBlocked = pending.some((card) => card.tone === "blocked");
    const lead = pending[0];
    return {
      badgeCount: pending.length,
      badgeTone: hasBlocked ? "blocked" : "attention",
      bubbleText: `${name}：${pending.length} 项待拍板 · ${lead.shortLabel}`,
      bubbleMeta: `点击展开 ${name} 主线并直达拍板卡`,
      bubbleTone: hasBlocked ? "blocked" : "urgent",
      captionText: `${name} · 桌宠 overlay`,
    };
  }

  if (blockedCount > 0) {
    return {
      badgeCount: 0,
      badgeTone: "zero",
      bubbleText: `${name}：${input.runningCount} 条产线运行中 · ${blockedCount} 项阻塞`,
      bubbleMeta: "点击查看阻塞详情",
      bubbleTone: "blocked",
      captionText: `${name} · 桌宠 overlay`,
    };
  }

  return {
    badgeCount: 0,
    badgeTone: "zero",
    bubbleText: `${name}：${input.runningCount} 条产线平稳运行 · 无待拍板`,
    bubbleMeta: `点击展开 ${name} 对话流`,
    bubbleTone: "calm",
    captionText: `${name} · 桌宠 overlay`,
  };
}

export type GateEventSource =
  | { readonly type: "foreman.worker"; readonly factoryId: string; readonly address: string; readonly state: string; readonly at?: string }
  | { readonly type: "foreman.alarm"; readonly alarmId: string; readonly factoryId: string | null; readonly at?: string }
  | { readonly type: "foreman.turn"; readonly factoryId: string; readonly status: string; readonly at?: string }
  | { readonly type: "hub.inbox"; readonly eventId: string; readonly tier: "L0" | "L1" | "L2"; readonly status: string; readonly at?: string }
  | { readonly type: "hub.outbox"; readonly seq: number; readonly cardId: string; readonly tier: "L0" | "L1" | "L2"; readonly status: string; readonly at?: string }
  | { readonly type: "canvas.state"; readonly factoryId: string; readonly nodeKey: string; readonly state: string; readonly at?: string }
  | { readonly type: "factory.created"; readonly factoryId: string; readonly name: string; readonly at?: string }
  | { readonly type: "v2.consumer"; readonly name: "hcEvents" | "outboxIngestor"; readonly status: string; readonly at?: string };

/** Formats real bus/worker/alarm events into zero-LLM gate log lines without fake token counts. */
export function buildGateEventLines(
  events: readonly GateEventSource[],
  nowMs: number = Date.now(),
): readonly HubGateEventLine[] {
  const fallbackAt = formatClockTime(nowMs);
  return events.map((event, index) => {
    const at = event.at ?? fallbackAt;
    let text: string;
    switch (event.type) {
      case "foreman.worker":
        text = `worker ${event.address} (${event.factoryId}) -> ${event.state}`;
        break;
      case "foreman.alarm":
        text = `alarm ${event.alarmId} (${event.factoryId ?? "global"}) recorded`;
        break;
      case "foreman.turn":
        text = `turn ${event.factoryId} -> ${event.status}`;
        break;
      case "hub.inbox":
        text = `hub_inbox ${event.tier} ${event.eventId} -> ${event.status}`;
        break;
      case "hub.outbox":
        text = `hub_outbox #${event.seq} ${event.tier} ${event.cardId} -> ${event.status}`;
        break;
      case "canvas.state":
        text = `canvas ${event.factoryId}/${event.nodeKey} -> ${event.state}`;
        break;
      case "factory.created":
        text = `factory ${event.name} (${event.factoryId}) created`;
        break;
      case "v2.consumer":
        text = `${event.name} ${event.status}`;
        break;
    }
    return {
      id: `gate-${index}-${event.type}`,
      at,
      text,
      zeroToken: true,
    };
  });
}

export interface AliasMentionDirective {
  readonly alias: string;
  readonly text: string;
}

/** Extracts the first `@alias` directive from a composer message, preserving the full text. */
export function parseAliasMention(text: string): AliasMentionDirective | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  const match = /(?:^|\s)@([a-zA-Z0-9][a-zA-Z0-9_-]*)/.exec(trimmed);
  if (match === null) return null;
  const alias = (match[1] ?? "").toLowerCase();
  if (alias === "") return null;
  return { alias, text: trimmed };
}

export type AliasRouteOutcomeKind =
  | "direct"
  | "unadopted"
  | "taking_over"
  | "unknown"
  | "ambiguous"
  | "send_failed";

/** Maps safe alias routing result codes onto user-facing feedback paths; only UNKNOWN_ALIAS means missing alias. */
export function aliasRouteOutcomeKind(code: string): AliasRouteOutcomeKind {
  switch (code.trim().toUpperCase()) {
    case "UNADOPTED_EXTERNAL":
      return "unadopted";
    case "TAKING_OVER":
      return "taking_over";
    case "AMBIGUOUS_ALIAS":
      return "ambiguous";
    case "UNKNOWN_ALIAS":
      return "unknown";
    case "WORKER_NOT_FOUND":
    case "IO_FAILED":
      return "send_failed";
    default:
      return "send_failed";
  }
}

export const FORBIDDEN_UI_COPY = [
  "Agents Hub",
  "大脑",
  "Foreman 脑",
  "designme.dev",
  "hc --keep",
  "/skill:",
  "DesignMe",
  "记忆抽屉",
  "留在画布",
  "未预选",
  "不会打断",
  "不中断",
  "已锁定规范",
  "Phase 2",
  "F5",
  "能力矩阵",
  "统一时间线",
  "无缝",
  "矩阵",
  "协同",
  "联动",
  "兜底",
  "落盘",
  "收口",
  "闭环",
] as const;

/** Scans UI copy for forbidden legacy terms, internal flags, or attribution leaks. */
export function findForbiddenUiCopy(text: string): readonly string[] {
  const lower = text.toLowerCase();
  const hits: string[] = [];
  for (const token of FORBIDDEN_UI_COPY) {
    if (lower.includes(token.toLowerCase())) {
      hits.push(token);
    }
  }
  return hits;
}

export interface HydratedCanvasSurface {
  readonly surfaceId: string;
  readonly outcome: OpenUIBoardOutcome | OpenUIFallbackOutcome;
  readonly pinned: boolean;
  readonly streaming?: boolean;
}

/**
 * Hydrates persisted `canvas_surfaces` rows into renderable OpenUI surface items.
 * - Rejects any row whose `source !== "assistant"` (authority guard).
 * - Gracefully degrades corrupted/non-board DSL rows to a structured `fallback`
 *   card instead of crashing startup.
 */
export function hydratePinnedCanvasSurfaces(
  records: readonly CanvasSurfaceRecord[],
): readonly HydratedCanvasSurface[] {
  const items: HydratedCanvasSurface[] = [];
  for (const record of records) {
    if (record.source !== "assistant") continue;
    const parsed = parseOpenUIReply({
      text: record.dsl,
      source: record.source,
      surfaceId: record.surfaceId,
      streaming: false,
    });
    if (parsed.kind === "rejected") continue;
    if (parsed.kind === "board" || parsed.kind === "fallback") {
      items.push({
        surfaceId: record.surfaceId,
        outcome: parsed,
        pinned: record.pinned,
        streaming: false,
      });
      continue;
    }
    items.push({
      surfaceId: record.surfaceId,
      outcome: {
        kind: "fallback",
        surfaceId: record.surfaceId,
        dsl: record.dsl,
        reason: "persisted surface did not contain a valid CanvasBoard",
        summary: `已钉住画板「${record.title}」内容无法解析为动态看板。`,
        warnings: [],
      },
      pinned: record.pinned,
      streaming: false,
    });
  }
  return items;
}
