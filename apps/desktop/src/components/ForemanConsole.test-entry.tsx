import { Storage, Text, View, mount, signal } from "nsh";
import type { JSX } from "nsh";
import { Button } from "nsh/base";
import { Window } from "nsh/desktop";
import { createBus } from "../../../../packages/hub/src/bus.ts";
import type { ForemanAlarm } from "../../../../packages/hub/src/foreman-alarms.ts";
import type {
  ConversationEntry,
  ConversationSnapshot,
} from "../../../../packages/hub/src/foreman-conversation.ts";
import type { MindcoreHandlePort } from "../../../../packages/hub/src/mindcore-port.ts";
import type { Factory } from "../../../../packages/node/src/domain/factory.ts";
import type { CellId, FactoryId } from "../../../../packages/node/src/domain/ids.ts";
import type { ExternalBrainModelPreference } from "../../../../packages/hub/src/external-brain-port.ts";
import type { TurnAdmission } from "../../../../packages/hub/src/foreman-resident.ts";
import { ForemanConsole } from "./ForemanConsole";
import {
  registerSceneRenderer,
  sceneRendererById,
  type SceneRenderer,
  type SceneRendererId,
  type SceneRendererProps,
} from "./SceneRenderer";
import type { SingleProcessHub } from "../single-process-hub";
import type { AttachedRepo } from "../factory-exec";
import type { LoginState } from "../login";
import type { UpdaterState } from "../updater";
import { describeModelPreference } from "../model-catalog";
import { agentName } from "../agents-hub-catalog";
import type { AgentsHubEngineClient } from "../agents-hub-engine";
import { engineAlertFor } from "../app-startup";
import { createDefaultV3Ports, type MindcoreNodeSnapshot, type V3UiPorts } from "../console-state-ports";
import { DEFAULT_ASSISTANT_NAME, createDefaultWorkTemplateSnapshot } from "../console-state-v3";
import type {
  FactorySceneIR,
  SceneEventIR,
  SceneExchangeRecordIR,
  SceneRefusalNoticeIR,
} from "./scene-ir-contract";

let sceneSubTotal = 0;
let sceneUnsubTotal = 0;
const sceneSubCount = signal(0);
const sceneUnsubCount = signal(0);
const takeoverHubLog = signal<readonly string[]>([]);
const takeoverSnapshotCalls = signal(0);
const takeoverSnapshotStale = signal(false);
const takeoverSnapshotFail = signal(false);
const exitLog = signal<readonly string[]>([]);
const herdrShouldSucceed = signal(false);
const openUrlShouldFail = signal(false);
const omitOpenUrl = signal(false);
const mstarShouldFail = signal(false);
const hcListCalls = signal(0);
const latestRefusal = signal<SceneRefusalNoticeIR | null>(null);
const clearedRefusalCount = signal(0);
const consoleSendLog = signal<readonly string[]>([]);
const consoleSendFail = signal(false);
const refusalSteerMode = signal<"none" | "chief" | "actor">("none");
const refusalSteerLog = signal<readonly string[]>([]);
const takeoverRefuse = signal(false);
const takeoverReject = signal(false);
const externalTerminalEnabled = signal(false);
const collabLog = signal<readonly string[]>([]);
const adoptedAliases = new Set<string>();
let collabHcLabelSync = true;

type SameCardAckReceipt = {
  ok: boolean; acknowledged: boolean; deliveredToOrche: boolean; deliveryCode?: string; message: string;
};
const sameCardAckResolvers: Array<(value: SameCardAckReceipt) => void> = [];
let releaseStalePersistView: (() => void) | null = null;

function resetCollabState(): void {
  collabLog.set([]);
  adoptedAliases.clear();
  collabHcLabelSync = true;
  sameCardAckResolvers.length = 0;
  releaseStalePersistView = null;
}
const prefixExternalActor = {
  id: "external:local:term-mid/wk-1",
  address: "term-mid/wk-1",
  machineId: "local",
  kind: "external_hc",
  role: "external",
  title: "外部前缀终端",
  statusSummary: "外部联调中",
  state: "working",
  takingOver: false,
  createdMs: null,
  updatedMs: null,
  hasMStarView: false,
} as const;

const pushExitLog = (entry: string): void => {
  exitLog.set([...exitLog(), entry].slice(-20));
};

const P2_CONSOLE_NOW = 1_735_193_000_000;

function buildFullP2ConsoleSceneIR(): FactorySceneIR {
  return {
    schemaVersion: 1,
    generatedAtMs: P2_CONSOLE_NOW,
    machines: [
      { id: "local", ownerLabel: "本机电脑", rawName: "local", kind: "local", status: "connected", endpointHint: "127.0.0.1:50981" },
      { id: "local-mini", ownerLabel: "工作室 Mini", rawName: "local-mini", kind: "lan", status: "connected", endpointHint: "100.108.6.56" },
      { id: "gcp-vps", ownerLabel: "云端主机", rawName: "gcp-vps", kind: "tailscale", status: "connected", endpointHint: "mstar.tailnet.ts.net" },
    ],
    factories: [
      { id: "factory-1", name: "一号项目", repoDisplayName: "mstar-factory", activeActorCount: 3, pendingDecisionCount: 1, takingOverCount: 0 },
      { id: "factory-2", name: "二号项目", repoDisplayName: "mstar-factory-preview", activeActorCount: 2, pendingDecisionCount: 0, takingOverCount: 0 },
    ],
    actors: [
      {
        id: "p2-orche", address: "local/hc-orche-1", machineId: "local", factoryId: "factory-1",
        kind: "managed_orche", role: "orche", title: "首页视觉方向统筹", statusSummary: "正在统筹首页视觉与三处产线进展",
        alias: "factory", duty: "总控与协作编排", adoptionMode: "managed",
        state: "working", takingOver: false, createdMs: P2_CONSOLE_NOW - 125_000, updatedMs: P2_CONSOLE_NOW,
        branch: "feat/home-visual", engineProfile: "OMP", modelName: "default-high", hasMStarView: true,
      },
      {
        id: "p2-color", address: "local/hc-pm-2", machineId: "local", factoryId: "factory-1", parentId: "p2-orche",
        kind: "managed_subagent", role: "pm", title: "移动端配色核对", statusSummary: "两套配色方案已出，等你挑一套",
        alias: "pm-color", duty: "移动端配色核对", adoptionMode: "managed",
        state: "waiting_decision", takingOver: false, createdMs: P2_CONSOLE_NOW - 238_500, updatedMs: P2_CONSOLE_NOW,
        branch: "feat/color", engineProfile: "Codex", modelName: "claude-sonnet-4", hasMStarView: false,
      },
      {
        id: "p2-dark", address: "local/hc-drt-3", machineId: "local", factoryId: "factory-1", parentId: "p2-orche",
        kind: "managed_subagent", role: "drt", title: "深色配色一致性检查", statusSummary: "正在核对深色主题对比度",
        alias: "drt-dark", duty: "深色配色一致性检查", adoptionMode: "managed",
        state: "working", takingOver: false, createdMs: P2_CONSOLE_NOW - 195_000, updatedMs: P2_CONSOLE_NOW,
        branch: "feat/dark-colors", engineProfile: "OMP", hasMStarView: false,
      },
      {
        id: "p2-review", address: "local/hc-mgr-4", machineId: "local", factoryId: "factory-1", parentId: "p2-orche",
        kind: "managed_subagent", role: "mgr", title: "跨引擎复核报告", statusSummary: "安全与边界复核已完成",
        alias: "mgr-review", duty: "跨引擎复核", adoptionMode: "managed",
        state: "done", takingOver: false, createdMs: P2_CONSOLE_NOW - 495_000, updatedMs: P2_CONSOLE_NOW,
        branch: "feat/review", engineProfile: "OMP", hasMStarView: false,
      },
      {
        id: "p2-mini-visual", address: "local-mini/hc-pm-5", machineId: "local-mini", factoryId: "factory-2",
        kind: "managed_subagent", role: "pm", title: "远程预览联调", statusSummary: "正在验证局域网预览与回退",
        alias: "mini-visual", duty: "远程预览联调", adoptionMode: "managed",
        state: "working", takingOver: false, createdMs: P2_CONSOLE_NOW - 150_000, updatedMs: P2_CONSOLE_NOW,
        branch: "feat/preview", engineProfile: "OMP", hasMStarView: false,
      },
      {
        id: "p2-mini-bench", address: "local-mini/hc-drt-6", machineId: "local-mini", factoryId: "factory-2",
        kind: "managed_subagent", role: "drt", title: "预览基准耗时核对", statusSummary: "正在核对预览打开耗时",
        alias: "mini-bench", duty: "预览基准耗时核对", adoptionMode: "managed",
        state: "working", takingOver: false, createdMs: P2_CONSOLE_NOW - 95_000, updatedMs: P2_CONSOLE_NOW,
        branch: "feat/bench", engineProfile: "OMP", hasMStarView: false,
      },
      {
        id: "p2-taking", address: "gcp-vps/hc-take-7", machineId: "gcp-vps",
        kind: "external_hc", role: "external", title: "夜间巡检报告复核", statusSummary: "你已接管现场",
        alias: "vps-relay", duty: "跨机中继值守", adoptionMode: "adopted_external",
        state: "taking_over", takingOver: true, createdMs: null, updatedMs: null, engineProfile: "OMP", hasMStarView: false,
      },
    ],
    exchanges: [
      {
        pairKey: "p2-mini-visual::p2-orche", actorAId: "p2-mini-visual", actorBId: "p2-orche", count: 3,
        bidirectional: true, latestDirection: "a_to_b", latestAtMs: P2_CONSOLE_NOW - 30_000, latestKind: "sync",
        latestSummary: "局域网预览联调同步", crossSpace: true,
      },
      {
        pairKey: "p2-mini-bench::p2-orche", actorAId: "p2-mini-bench", actorBId: "p2-orche", count: 2,
        bidirectional: false, latestDirection: "a_to_b", latestAtMs: P2_CONSOLE_NOW - 45_000, latestKind: "report",
        latestSummary: "预览基准耗时回报", crossSpace: true,
      },
      {
        pairKey: "p2-orche::p2-taking", actorAId: "p2-orche", actorBId: "p2-taking", count: 5,
        bidirectional: true, latestDirection: "a_to_b", latestAtMs: P2_CONSOLE_NOW - 20_000, latestKind: "verdict",
        latestSummary: "异常接管协作同步", crossSpace: true,
      },
      {
        pairKey: "p2-mini-bench::p2-mini-visual", actorAId: "p2-mini-bench", actorBId: "p2-mini-visual", count: 1,
        bidirectional: false, latestDirection: "a_to_b", latestAtMs: P2_CONSOLE_NOW - 70_000, latestKind: "memo",
        latestSummary: "预览耗时与配色互通", crossSpace: false,
      },
      {
        pairKey: "p2-color::p2-review", actorAId: "p2-color", actorBId: "p2-review", count: 3,
        bidirectional: true, latestDirection: "a_to_b", latestAtMs: P2_CONSOLE_NOW - 50_000, latestKind: "verdict",
        latestSummary: "配色核验同步", crossSpace: false,
      },
    ],
    recentExchanges: [
      {
        id: "p2-ex-1", fromActorId: "p2-mini-visual", toActorId: "p2-orche",
        fromAlias: "mini-visual", toAlias: "factory", protocol: "hc_envelope", kind: "sync",
        summary: "局域网预览联调同步", body: "<hc from=\"mini-visual\">sync: 局域网预览联调同步</hc>",
        occurredAtMs: P2_CONSOLE_NOW - 30_000,
      },
      {
        id: "p2-ex-2", fromActorId: "p2-mini-bench", toActorId: "p2-orche",
        fromAlias: "mini-bench", toAlias: "factory", protocol: "hc_envelope", kind: "report",
        summary: "预览基准耗时回报", body: "<hc from=\"mini-bench\">report: 预览基准耗时回报</hc>",
        occurredAtMs: P2_CONSOLE_NOW - 45_000,
      },
      {
        id: "p2-ex-3", fromActorId: "p2-orche", toActorId: "p2-taking",
        fromAlias: "factory", toAlias: "vps-relay", protocol: "hc_envelope", kind: "verdict",
        summary: "异常接管协作同步", body: "<hc from=\"factory\">verdict: 异常接管协作同步</hc>",
        occurredAtMs: P2_CONSOLE_NOW - 20_000,
      },
      {
        id: "p2-ex-4", fromActorId: "p2-color", toActorId: "p2-review",
        fromAlias: "pm-color", toAlias: "mgr-review", protocol: "hc_envelope", kind: "verdict",
        summary: "配色核验同步", body: "<hc from=\"pm-color\">verdict: 配色核验同步</hc>",
        occurredAtMs: P2_CONSOLE_NOW - 50_000,
      },
    ],
    decisions: [
      {
        id: "d-full-1", factoryId: "factory-1", actorId: "p2-color",
        title: "移动端配色选暖色还是冷色？", summary: "两套视觉方向都已出预览，按你的审美挑一个。",
        options: [{ id: "warm", label: "暖色更有活力" }, { id: "cool", label: "冷色更沉稳" }],
        createdMs: P2_CONSOLE_NOW - 60_000,
      },
    ],
    memories: [
      {
        scope: "factory", factoryId: "factory-1", label: "mstar-factory · Mindcore 0.7.0", rev: 12,
        rememberedCount: 8, pendingCount: 2, notes: ["喜欢简洁排版"], liveConnected: true,
        mcpBinaryAvailable: true, mcpCommandHint: "mstar-factory-mind --stdio --factory factory-1",
        candidates: [
          { id: "mc-full-1", scope: "factory", factoryId: "factory-1", summary: "偏好留白多一点", kind: "preference", principal: "owner", source: "capture", status: "pending" },
        ],
      },
      {
        scope: "factory", factoryId: "factory-2", label: "预览项目 · Mindcore 0.7.0", rev: 7,
        rememberedCount: 5, pendingCount: 1, notes: ["先给结论和效果"], liveConnected: true,
        mcpBinaryAvailable: false,
        candidates: [
          { id: "mc-full-2", scope: "factory", factoryId: "factory-2", summary: "预览链接优先给局域网直连", kind: "preference", principal: "owner", source: "capture", status: "pending" },
        ],
      },
      {
        scope: "hub", label: "跨项目共享偏好 · Mindcore 0.7.0", rev: 4,
        rememberedCount: 16, pendingCount: 0, notes: ["只展示真实已耗时"], candidates: [], liveConnected: true,
      },
    ],
    summary: {
      activeFactories: 2, runningActors: 4, externalActors: 1, pendingDecisions: 1,
      takingOverActors: 1, blockedActors: 0, filteredNoiseCount: 6,
    },
  };
}

function buildCollabAliasConsoleSceneIR(): FactorySceneIR {
  return {
    schemaVersion: 1,
    generatedAtMs: P2_CONSOLE_NOW,
    machines: [
      { id: "local", ownerLabel: "本机电脑", rawName: "local", kind: "local", status: "connected" },
      { id: "gcp-vps", ownerLabel: "云端主机", rawName: "gcp-vps", kind: "tailscale", status: "connected" },
    ],
    factories: [
      { id: "c-f1", name: "协作一号", repoDisplayName: "mstar-factory", activeActorCount: 2, pendingDecisionCount: 1, takingOverCount: 0 },
      { id: "c-f2", name: "协作二号", repoDisplayName: "mstar-factory-preview", activeActorCount: 1, pendingDecisionCount: 0, takingOverCount: 0 },
    ],
    actors: [
      {
        id: "c-orche", address: "local/hc-orche-1", machineId: "local", factoryId: "c-f1",
        kind: "managed_orche", role: "orche", title: "协作总管", statusSummary: "正在统筹协作流",
        alias: "factory", duty: "总控与协作编排", adoptionMode: "managed",
        state: "working", takingOver: false, createdMs: P2_CONSOLE_NOW - 125_000, updatedMs: P2_CONSOLE_NOW,
        hasMStarView: false,
      },
      {
        id: "c-child", address: "local/hc-pm-2", machineId: "local", factoryId: "c-f1", parentId: "c-orche",
        kind: "managed_subagent", role: "pm", title: "配色方案核对", statusSummary: "等配色确认",
        alias: "pm-color", duty: "移动端配色", adoptionMode: "managed",
        state: "waiting_decision", takingOver: false, createdMs: P2_CONSOLE_NOW - 65_000, updatedMs: P2_CONSOLE_NOW,
        hasMStarView: false,
      },
      {
        id: "c-mind", address: "local/hc-mind-3", machineId: "local", factoryId: "c-f2",
        kind: "managed_orche", role: "orche", title: "记忆库维护", statusSummary: "索引重建中",
        alias: "mindcore", duty: "记忆库内核与检索", adoptionMode: "managed",
        state: "working", takingOver: false, createdMs: P2_CONSOLE_NOW - 90_000, updatedMs: P2_CONSOLE_NOW,
        hasMStarView: false,
      },
      {
        id: "c-harness", address: "local/hc-hub-4", machineId: "local",
        kind: "external_hc", role: "external", title: "工作流桥接会话", statusSummary: "只读观察",
        alias: "harness", duty: "工作流编排与视图桥接", adoptionMode: "readonly_external",
        state: "working", takingOver: false, createdMs: null, updatedMs: null, hasMStarView: false,
      },
      {
        id: "c-taking", address: "gcp-vps/hc-take-5", machineId: "gcp-vps",
        kind: "external_hc", role: "external", title: "夜间巡检报告", statusSummary: "你已接管现场",
        alias: "vps-relay", duty: "跨机中继值守", adoptionMode: "adopted_external",
        state: "taking_over", takingOver: true, createdMs: null, updatedMs: null, hasMStarView: false,
      },
    ],
    decisions: [
      {
        id: "c-dec-1", factoryId: "c-f1", actorId: "c-child",
        title: "配色方案等你拍板？", summary: "两套配色已出预览。",
        options: [{ id: "warm", label: "暖色" }, { id: "cool", label: "冷色" }],
        createdMs: P2_CONSOLE_NOW - 60_000,
      },
    ],
    memories: [],
    exchanges: [
      {
        pairKey: "c-mind::c-orche", actorAId: "c-mind", actorBId: "c-orche", count: 5,
        bidirectional: true, latestDirection: "a_to_b", latestAtMs: P2_CONSOLE_NOW - 30_000,
        latestKind: "sync", latestSummary: "检索快照进度同步", crossSpace: false,
      },
    ],
    recentExchanges: [
      {
        id: "c-ex-1", fromActorId: "c-mind", toActorId: "c-orche",
        fromAlias: "mindcore", toAlias: "factory", protocol: "hc_envelope", kind: "sync",
        summary: "检索快照进度同步", body: "<hc from=\"mindcore\">sync: 检索快照进度同步</hc>",
        occurredAtMs: P2_CONSOLE_NOW - 30_000,
      },
      {
        id: "c-ex-2", fromActorId: "c-orche", toActorId: "c-mind",
        fromAlias: "factory", toAlias: "mindcore", protocol: "hc_envelope", kind: "task",
        summary: "派发索引重建任务", body: "<hc from=\"factory\">task: 派发索引重建任务</hc>",
        occurredAtMs: P2_CONSOLE_NOW - 90_000,
      },
    ],
    summary: {
      activeFactories: 2, runningActors: 2, externalActors: 2, pendingDecisions: 1,
      takingOverActors: 1, blockedActors: 0, filteredNoiseCount: 2,
    },
  };
}

const COLLAB_ALIAS_OLDER_EXCHANGES: readonly SceneExchangeRecordIR[] = [1, 2, 3].map((n) => ({
  id: `c-ex-old-${n}`,
  fromActorId: "c-orche",
  toActorId: "c-mind",
  fromAlias: "factory",
  toAlias: "mindcore",
  protocol: "chief_route",
  kind: "task",
  summary: `超出预览切片的旧往来 ${n}`,
  body: `<hc from="factory">task: 旧往来 ${n}</hc>`,
  occurredAtMs: P2_CONSOLE_NOW - 100_000 - n * 1000,
}));

const COLLAB_ALIAS_FULL_EXCHANGES: readonly SceneExchangeRecordIR[] = [
  ...(buildCollabAliasConsoleSceneIR().recentExchanges ?? []),
  ...COLLAB_ALIAS_OLDER_EXCHANGES,
];

function buildSubPortOrderingsSceneIR(): FactorySceneIR {
  const root = (
    id: string,
    alias: string,
    address: string,
  ): FactorySceneIR["actors"][number] => ({
    id,
    address,
    machineId: "local",
    kind: "managed_orche",
    role: "orche",
    title: alias,
    statusSummary: "协作统筹中",
    alias,
    state: "working",
    takingOver: false,
    createdMs: P2_CONSOLE_NOW - 60_000,
    updatedMs: P2_CONSOLE_NOW,
    hasMStarView: false,
  });
  return {
    schemaVersion: 1,
    generatedAtMs: P2_CONSOLE_NOW,
    machines: [{ id: "local", ownerLabel: "本机电脑", rawName: "local", kind: "local", status: "connected" }],
    factories: [{ id: "c-f1", name: "外部端口产线", activeActorCount: 4, pendingDecisionCount: 0, takingOverCount: 0 }],
    actors: [
      root("b-owner", "owner-b", "local/hc-b-owner"),
      root("a-owner", "owner-a", "local/hc-a-owner"),
      root("a-peer", "peer-a", "local/hc-a-peer"),
      root("z-peer", "peer-z", "local/hc-z-peer"),
    ],
    decisions: [],
    memories: [],
    exchanges: [
      {
        pairKey: "a-peer|b-owner",
        actorAId: "a-peer",
        actorBId: "b-owner",
        count: 1,
        bidirectional: true,
        latestDirection: "a_to_b",
        latestAtMs: P2_CONSOLE_NOW - 10_000,
        latestKind: "task",
        latestSummary: "外部端口任务同步 A",
        crossSpace: false,
      },
      {
        pairKey: "z-peer|a-owner",
        actorAId: "z-peer",
        actorBId: "a-owner",
        count: 1,
        bidirectional: true,
        latestDirection: "b_to_a",
        latestAtMs: P2_CONSOLE_NOW - 20_000,
        latestKind: "task",
        latestSummary: "外部端口任务同步 Z",
        crossSpace: false,
      },
    ],
    recentExchanges: [],
    summary: {
      activeFactories: 1, runningActors: 4, externalActors: 0, pendingDecisions: 0,
      takingOverActors: 0, blockedActors: 0, filteredNoiseCount: 0,
    },
  };
}
let fakeHubCounter = 0;

const fakeSteerChief = async (text: string) => {
  refusalSteerLog.set([...refusalSteerLog(), `chief:${text}`]);
  return { status: "admitted" as const, turnId: "steer-chief-1", humanSequence: 1 };
};

const fakeSteerActor = async (actorId: string, text: string) => {
  refusalSteerLog.set([...refusalSteerLog(), `actor:${actorId}:${text}`]);
  if (actorId !== "wk-1") return { ok: false as const, code: "WORKER_NOT_FOUND" as const };
  return { ok: true as const, value: { sent: true } };
};

const V08_THEME_ID = "w2-v08-theme-swap";
const V08_THEME_EVENT: SceneEventIR = {
  id: "ev-v08-swap",
  kind: "exchange_observed",
  occurredAtMs: P2_CONSOLE_NOW + 1,
  fromActorId: "fac-v08:orche",
  toActorId: "fac-v08:pm",
  exchangeKind: "report",
  protocol: "chief_route",
  label: "子进程汇报进度",
};

function buildV08ThemeSwapSceneIR(): FactorySceneIR {
  return {
    schemaVersion: 1,
    generatedAtMs: P2_CONSOLE_NOW,
    machines: [{ id: "local", ownerLabel: "本机电脑", rawName: "local", kind: "local", status: "connected" }],
    factories: [{
      id: "fac-v08",
      name: "指挥闭环项目",
      repoHandle: "repo-core",
      repoDisplayName: "core-app",
      defaultBranch: "main",
      activeActorCount: 2,
      pendingDecisionCount: 1,
      takingOverCount: 0,
      repos: [
        { repoHandle: "repo-core", displayName: "core-app", defaultBranch: "main", path: "/work/core" },
        { repoHandle: "repo-ui", displayName: "ui-app", defaultBranch: "feat/ui", path: "/work/ui" },
      ],
      harnessSummary: {
        activeWorkflows: 2,
        pendingBundleCount: 3,
        pendingDecisionCount: 1,
        updatedAtMs: P2_CONSOLE_NOW,
        source: "snapshot",
      },
    }],
    actors: [
      {
        id: "fac-v08:orche", address: "local/orche-v08", machineId: "local", factoryId: "fac-v08",
        kind: "managed_orche", role: "orche", title: "编排主线", statusSummary: "推进中", alias: "chief-v08",
        state: "working", takingOver: false, createdMs: null, updatedMs: null, hasMStarView: false,
      },
      {
        id: "fac-v08:pm", address: "local/pm-v08", machineId: "local", factoryId: "fac-v08", parentId: "fac-v08:orche",
        kind: "managed_subagent", role: "pm", title: "界面任务", statusSummary: "开发中",
        state: "working", takingOver: false, createdMs: null, updatedMs: null, hasMStarView: false,
      },
    ],
    decisions: [{
      id: "dec-v08-1", factoryId: "fac-v08", actorId: "fac-v08:orche",
      title: "确认合并方案", summary: "是否合入双目录改动",
      options: [{ id: "approve", label: "同意" }], createdMs: P2_CONSOLE_NOW,
      source: "outbox", targetAlias: "@chief-v08",
    }],
    memories: [{
      scope: "factory", factoryId: "fac-v08", label: "项目记忆", rev: 4, rememberedCount: 9, pendingCount: 1,
      notes: ["保持目录约定"], candidates: [], liveConnected: true,
      mcpBinaryAvailable: true, mcpCommandHint: "mstar-mcp --serve",
    }],
    summary: {
      activeFactories: 1, runningActors: 2, externalActors: 0, pendingDecisions: 1,
      takingOverActors: 0, blockedActors: 0, filteredNoiseCount: 0,
    },
  };
}

function V08ThemeCaptureCanvas(props: SceneRendererProps): JSX.Element {
  return (
    <View testID="w2-v08-custom-theme" class="p-4">
      <Text testID="w2-v08-custom-payload">
        {JSON.stringify({
          ir: props.ir,
          events: props.events.map((event) => ({
            id: event.id,
            kind: event.kind,
            exchangeKind: event.exchangeKind,
            protocol: event.protocol,
          })),
          detailMode: props.detailMode,
          actionTypes: {
            onSelectActor: typeof props.actions.onSelectActor,
            onSelectDecision: typeof props.actions.onSelectDecision,
            onSelectMemory: typeof props.actions.onSelectMemory,
            onOpenPreview: typeof props.actions.onOpenPreview,
            onTakeOver: typeof props.actions.onTakeOver,
            onHandBack: typeof props.actions.onHandBack,
            onJumpDecision: typeof props.actions.onJumpDecision,
          },
        })}
      </Text>
    </View>
  );
}

function createFakeHub(options?: {
  readonly withSceneEvents?: boolean;
  readonly withPrefixExternalSnapshot?: boolean;
  readonly withDecisionSceneSnapshot?: boolean;
  readonly withMindSnapshot?: boolean;
  readonly withFullP2Console?: boolean;
  readonly withTakeoverSnapshot?: boolean;
  readonly withCollabAliasScene?: boolean;
  readonly withSubPortOrderings?: boolean;
  readonly withoutAliasActorId?: string;
  readonly withV08ThemeSnapshot?: boolean;
  readonly withMultiRepoLaunch?: boolean;
  readonly withL2LoopSnapshot?: boolean;
  readonly l2LoopScenario?: "deferred-retry" | "view-fail-delivered" | "same-card-deferred" | "stale-persist-view" | "overlap-persist";
  readonly failWhenReady?: boolean;
  readonly withoutChiefSend?: boolean;
}): SingleProcessHub {
  const bus = createBus();
  const factories: Factory[] = [];
  const conversations = new Map<string, ConversationSnapshot["entries"][number][]>();
  let alarms: ForemanAlarm[] = [];
  const working = new Set<string>();
  let factoryCounter = 0;
  let alarmCounter = 0;
  let turnCounter = 0;
  let entrySeq = 0;
  const hubId = `hub-${++fakeHubCounter}`;
  const mountedRepos: AttachedRepo[] = [];
  const repoBindings = new Map<string, FactoryId | null>();
  const chiefEntries: ConversationEntry[] = [];
  let chiefInFlight = false;
  let chiefSeq = 0;
  let chiefLastHuman: string | null = null;
  let mindCandidateSeq = 0;
  let snapshotTakingOver = false;
  const hubMindState = {
    candidates: [] as {
      readonly id: string;
      readonly text: string;
      readonly principal: string;
      readonly kind: string;
      readonly source: string;
      status: "pending" | "promoted" | "dropped";
    }[],
    records: [] as string[],
  };
  const unsupportedMind = async () => ({
    ok: false as const,
    code: "UNAVAILABLE" as const,
    message: "unused",
  });
  const hubMindHandle: MindcoreHandlePort = {
    mindId: "hub",
    principalId: "hub-chief",
    async capture(request) {
      mindCandidateSeq += 1;
      const id = `cand-hub-${mindCandidateSeq}`;
      hubMindState.candidates.push({
        id,
        text: request.content,
        principal: "hub-chief",
        kind: request.kind ?? "conversation",
        source: "mindcore",
        status: "pending",
      });
      return { ok: true, value: { candidateIds: [id] } };
    },
    async listProfileRecords() {
      return {
        ok: true,
        value: [
          ...hubMindState.candidates
            .filter((candidate) => candidate.status === "pending")
            .map((candidate) => ({
              recordId: candidate.id,
              content: candidate.text,
              kind: candidate.kind,
              status: "pending",
            })),
          ...hubMindState.records.map((content, index) => ({
            recordId: `rec-hub-${index + 1}`,
            content,
            kind: "conversation",
            status: "promoted",
          })),
        ],
      };
    },
    async review(request) {
      const candidate = hubMindState.candidates.find(
        (item) => item.id === request.candidateId,
      );
      if (candidate === undefined) {
        return { ok: false, code: "NOT_FOUND", message: "candidate missing" };
      }
      if (request.decision === "promote") {
        candidate.status = "promoted";
        hubMindState.records.push(candidate.text);
      } else {
        candidate.status = "dropped";
      }
      return { ok: true, value: undefined };
    },
    async absorb(request) {
      const ids = new Set(request?.candidateIds ?? []);
      for (const candidate of hubMindState.candidates) {
        if (candidate.status !== "pending") continue;
        if (ids.size > 0 && !ids.has(candidate.id)) continue;
        candidate.status = "promoted";
        hubMindState.records.push(candidate.text);
      }
      return { ok: true, value: undefined };
    },
    async recallContext() {
      return {
        ok: true,
        value: {
          records: hubMindState.records.map((content, index) => ({
            recordId: `rec-hub-${index + 1}`,
            content,
          })),
          knowledge: [],
        },
      };
    },
    adopt: unsupportedMind,
    issueGrant: unsupportedMind,
    listGrants: async () => ({ ok: true, value: [] }),
    revokeGrant: async () => ({ ok: true, value: undefined }),
    startIngest: unsupportedMind,
    ingestStep: unsupportedMind,
    ingestAnswer: unsupportedMind,
    ingestStatus: unsupportedMind,
    runContributions: unsupportedMind,
    knowledgeListPage: async () => ({ ok: true, value: { entries: [] } }),
    close: async () => ({ ok: true, value: undefined }),
  };
  const pushChief = (
    role: ConversationEntry["role"],
    text: string,
  ): ConversationEntry => {
    chiefSeq += 1;
    const entry: ConversationEntry = {
      sequence: chiefSeq,
      occurredAt: new Date(Date.now() + chiefSeq).toISOString(),
      role,
      text,
    };
    chiefEntries.push(entry);
    return entry;
  };

  const emitFrame = (
    factoryId: string,
    frame:
      | { kind: "text"; text: string }
      | { kind: "thought"; text: string }
      | { kind: "tool_call"; callId: string; name: string }
      | { kind: "status"; status: string },
  ) => bus.emit({ type: "foreman.frame", factoryId, frame });

  const pushEntry = (factoryId: string, role: "human" | "foreman" | "turn-failed", text: string) => {
    entrySeq += 1;
    const list = conversations.get(factoryId) ?? [];
    conversations.set(factoryId, [
      ...list,
      { sequence: entrySeq, occurredAt: new Date().toISOString(), role, text },
    ]);
    return entrySeq;
  };

  const raiseAlarm = (text: string, targetFactoryId: string | null): void => {
    const alarm: ForemanAlarm = {
      alarmId: `alarm-${++alarmCounter}`,
      factoryId: targetFactoryId,
      reason: text.includes("英文技术")
        ? "wake reclaim unproven: worktree running Foreman"
        : text.includes("全局")
          ? "重启恢复未完成，需要确认状态"
          : "模型请求超时，需要确认已恢复",
      createdAt: new Date().toISOString(),
      acknowledgedAt: null,
    };
    alarms = [alarm, ...alarms];
    bus.emit({ type: "foreman.alarm", alarm });
  };

  const sceneListeners = new Set<(event: SceneEventIR) => void>();
  let cHarnessFactoryId: string | undefined = "c-f1";
  let l2AckCallCount = 0;
  let sameCardAckedOption: string | null = null;
  if (options?.withV08ThemeSnapshot === true) {
    factories.push({ id: "fac-v08" as FactoryId, name: "指挥闭环项目", charterPath: null, runState: "running" });
    factoryCounter = 1;
  }
  if (options?.withMultiRepoLaunch === true || options?.withL2LoopSnapshot === true) {
    factories.push({ id: "factory-1" as FactoryId, name: "多目录开工项目", charterPath: null, runState: "running" });
    factoryCounter = 1;
  }
  if (options?.withMultiRepoLaunch === true) {
    mountedRepos.push(
      { repoHandle: "repo_alpha", displayName: "alpha", defaultBranch: "main", headCommit: "111122223333", ignoresMstar: true },
      { repoHandle: "repo_beta", displayName: "beta", defaultBranch: "feat/ui", headCommit: "444455556666", ignoresMstar: true },
    );
    repoBindings.set("repo_alpha", "factory-1" as FactoryId);
    repoBindings.set("repo_beta", "factory-1" as FactoryId);
  }
  if (options?.withFullP2Console === true) {
    factories.push(
      { id: "factory-1" as FactoryId, name: "一号项目", charterPath: null, runState: "running" },
      { id: "factory-2" as FactoryId, name: "二号项目", charterPath: null, runState: "running" },
    );
    factoryCounter = 2;
    const seedChief: readonly (readonly ["human" | "foreman", string, string])[] = [
      ["human", "2026-12-26T22:28:00.000Z", "帮我把首页视觉和移动端配色推进一下，跨引擎复核也别落下。"],
      ["foreman", "2026-12-26T22:28:20.000Z", "已安排总管统筹首页视觉，开发核对移动端配色，跨引擎复核也在并行推进。"],
      ["human", "2026-12-26T22:30:00.000Z", "需要你拿主意的标出来，夜间巡检我先亲自看看。"],
      ["foreman", "2026-12-26T22:30:15.000Z", "收到：移动端配色等你拍板，夜间巡检已标为你正在亲自处理，其余事项平稳推进。"],
    ];
    for (const [role, occurredAt, text] of seedChief) {
      chiefEntries.push({ sequence: ++chiefSeq, occurredAt, role, text });
    }
    alarms = [
      {
        alarmId: "alarm-1",
        factoryId: "factory-1",
        reason: "移动端配色方向有两套方案，等你确认后再推进",
        createdAt: "2026-12-26T22:31:00.000Z",
        acknowledgedAt: null,
      },
    ];
  }

  const hubBase: SingleProcessHub = {
    bus,
    store: null as unknown as SingleProcessHub["store"],
    episodes: {} as SingleProcessHub["episodes"],
    reasoner: null,
    activeWork: () => working.size,
    whenReady:
      options?.failWhenReady === true
        ? () => Promise.reject(new Error("SINGLE_PROCESS_HUB_OPEN_FAILED"))
        : async () => {},
    turnActive: () => working.size > 0,
    drain: async () => {},
    resume: async () => {},
    dispose: async () => {},
    listFactories: () => [...factories],
    createFactory: async (name) => {
      const trimmed = name.trim();
      if (trimmed === "" || trimmed.length > 80 || trimmed === "保存失败") return null;
      factoryCounter += 1;
      const created: Factory = {
        id: `factory-${factoryCounter}` as FactoryId,
        name: trimmed,
        charterPath: null,
        runState: "running",
      };
      factories.push(created);
      return created;
    },
    prepareFactory: async () => {},
    readConversation: async (factoryId) => {
      const factory = factories.find((item) => item.id === factoryId);
      if (!factory) return null;
      return {
        factoryName: factory.name,
        entries: conversations.get(factoryId) ?? [],
        turn: { inFlight: working.has(factoryId), humanSequence: null },
      };
    },
    sendChiefMessage: async (text) => {
      consoleSendLog.set([...consoleSendLog(), text]);
      if (consoleSendFail()) return { status: "busy" };
      if (text.includes("模拟拒绝")) return { status: "busy" };
      if (text.includes("未知拒绝")) {
        return { status: "refused", reason: "UNKNOWN_REFUSAL_CODE" } as unknown as TurnAdmission;
      }
      pushChief("human", text);
      chiefLastHuman = text;
      if (text.includes("告警")) {
        raiseAlarm(text, text.includes("全局") ? null : (factories[0]?.id ?? "hub"));
        return { status: "refused", reason: "latched" };
      }
      if (text.includes("立即失败")) {
        pushChief("turn-failed", "");
        bus.emit({ type: "foreman.turn", factoryId: "hub", status: "failed" });
        return { status: "admitted", turnId: `chief-${++turnCounter}`, humanSequence: chiefSeq };
      }
      if (text.includes("协议块测试")) {
        const reply = "已核对当前进展，等你确认方向。";
        pushChief(
          "foreman",
          `${reply}\n\n\`\`\`mstar-intent\n{"action":"dispatch","secret":"CONSOLE_SECRET_INTENT"}\n\`\`\``,
        );
        pushChief("foreman", '```mstar-intent\n{"action":"reply_only"}\n```');
        await hubMindHandle.capture({
          content: `user: ${text}\nassistant: ${reply}`,
          kind: "conversation",
        });
        return { status: "admitted", turnId: `chief-${++turnCounter}`, humanSequence: chiefSeq };
      }
      if (text.includes("仅意图回复")) {
        pushChief(
          "foreman",
          '```mstar-intent\n{"action":"reply_only","secret":"CHIEF_SECRET_INTENT"}\n```',
        );
        return { status: "admitted", turnId: `chief-${++turnCounter}`, humanSequence: chiefSeq };
      }
      if (text.includes("快答")) {
        const reply = `收到：${text}`;
        pushChief("foreman", reply);
        await hubMindHandle.capture({
          content: `user: ${text}\nassistant: ${reply}`,
          kind: "conversation",
        });
        return { status: "admitted", turnId: `chief-${++turnCounter}`, humanSequence: chiefSeq };
      }
      if (text.includes("记住")) {
        const reply = "好的，我记下了。";
        pushChief("foreman", reply);
        await hubMindHandle.capture({
          content: `user: ${text}\nassistant: ${reply}`,
          kind: "conversation",
        });
        return { status: "admitted", turnId: `chief-${++turnCounter}`, humanSequence: chiefSeq };
      }
      if (text.includes("自然完成")) {
        chiefInFlight = true;
        setTimeout(async () => {
          chiefInFlight = false;
          const reply = "已整理完成，可以继续留言。";
          pushChief("foreman", reply);
          await hubMindHandle.capture({
            content: `user: ${text}\nassistant: ${reply}`,
            kind: "conversation",
          });
          bus.emit({ type: "foreman.turn", factoryId: "hub", status: "completed" });
        }, 120);
        return { status: "admitted", turnId: `chief-${++turnCounter}`, humanSequence: chiefSeq };
      }
      chiefInFlight = true;
      return { status: "admitted", turnId: `chief-${++turnCounter}`, humanSequence: chiefSeq };
    },
    listChiefMessages: () => [...chiefEntries],
    readChiefConversation: async () => ({
      factoryName: "小星",
      entries: [...chiefEntries],
      turn: {
        inFlight: chiefInFlight,
        humanSequence:
          [...chiefEntries].reverse().find((entry) => entry.role === "human")?.sequence ?? null,
      },
    }),
    setChiefSelectedFactory: (factoryId) => {
      const label = `选厂:${hubId}:${factoryId ?? "none"}`;
      queueMicrotask(() => pushExitLog(label));
    },
    cancelChiefTurn: async () => {
      if (chiefLastHuman?.includes("取消失败")) {
        throw new Error("simulated cancel failure");
      }
      if (!chiefInFlight) return;
      chiefInFlight = false;
      pushChief("foreman", "已停止本轮生成，可继续留言。");
      bus.emit({ type: "foreman.turn", factoryId: "hub", status: "cancelled" });
    },
    hubMind: () => hubMindHandle,
    reviewChiefCandidate: async (candidateId, action) => {
      const res = await hubMindHandle.review({
        candidateId,
        decision: action === "promote" ? "promote" : "drop",
      });
      if (!res.ok) return { ok: false, code: res.code, message: res.message };
      const status: "promoted" | "dropped" = action === "promote" ? "promoted" : "dropped";
      return { ok: true, value: { candidateId, status } };
    },
    absorbChiefCandidates: async () => {
      const pendingIds = hubMindState.candidates
        .filter((candidate) => candidate.status === "pending")
        .map((candidate) => candidate.id);
      const promotedIds: string[] = [];
      for (const candidateId of pendingIds) {
        const res = await hubMindHandle.review({ candidateId, decision: "promote" });
        if (!res.ok) {
          return {
            ok: false,
            code: res.code,
            message: res.message,
            promoted: promotedIds.length,
            promotedIds,
          };
        }
        promotedIds.push(candidateId);
      }
      return { ok: true, promoted: promotedIds.length, promotedIds };
    },
    sendMessage: async (factoryId, text) => {
      if (text.includes("模拟拒绝")) {
        return { status: "busy" };
      }
      const humanSequence = pushEntry(factoryId, "human", text);
      if (text.includes("协议块测试")) {
        pushEntry(
          factoryId,
          "foreman",
          '已核对当前进展，等你确认方向。\n\n```mstar-intent\n{"action":"dispatch","secret":"CONSOLE_SECRET_INTENT"}\n```',
        );
        pushEntry(factoryId, "foreman", '```mstar-intent\n{"action":"reply_only"}\n```');
        return { status: "admitted", turnId: `turn-${++turnCounter}`, humanSequence };
      }
      if (text.includes("告警")) {
        raiseAlarm(text, text.includes("全局") ? null : factoryId);
        return { status: "refused", reason: "latched" };
      }
      if (text.includes("立即失败")) {
        pushEntry(factoryId, "turn-failed", "");
        bus.emit({ type: "foreman.turn", factoryId, status: "failed" });
        return { status: "admitted", turnId: `turn-${++turnCounter}`, humanSequence };
      }
      working.add(factoryId);
      emitFrame(factoryId, { kind: "thought", text: "先核对目录结构" });
      emitFrame(factoryId, { kind: "tool_call", callId: "call-1", name: "list_files" });
      emitFrame(factoryId, { kind: "status", status: "failed" });
      if (text.includes("自然完成")) {
        emitFrame(factoryId, { kind: "text", text: "正在整理变更，" });
        setTimeout(() => {
          working.delete(factoryId);
          pushEntry(factoryId, "foreman", "已整理完成，可以继续留言。");
          bus.emit({ type: "foreman.turn", factoryId, status: "completed" });
        }, 120);
      } else {
        emitFrame(factoryId, { kind: "text", text: "正在整理变更，" });
        emitFrame(factoryId, { kind: "text", text: "稍等片刻。" });
      }
      return { status: "admitted", turnId: `turn-${++turnCounter}`, humanSequence };
    },
    cancelTurn: async (factoryId) => {
      const entries = conversations.get(factoryId) ?? [];
      const lastHuman = [...entries].reverse().find((entry) => entry.role === "human");
      if (lastHuman?.text.includes("取消失败")) {
        throw new Error("simulated cancel failure");
      }
      if (!working.delete(factoryId)) return;
      pushEntry(factoryId, "turn-failed", "");
      bus.emit({
        type: "foreman.episode",
        event: {
          factoryId: factoryId as FactoryId,
          cellId: "cell-1" as CellId,
          status: "aborted",
        },
      });
    },
    listAlarms: () => alarms,
    acknowledgeAlarm: (alarmId) => {
      const target = alarms.find((alarm) => alarm.alarmId === alarmId && alarm.acknowledgedAt === null);
      if (!target) return false;
      alarms = alarms.map((alarm) =>
        alarm.alarmId === alarmId ? { ...alarm, acknowledgedAt: new Date().toISOString() } : alarm,
      );
      return true;
    },
    listModels: async () => ({
      ok: true as const,
      value: {
        providers: [
          {
            id: "openai",
            kind: "real" as const,
            displayName: "OpenAI",
            isDefault: true,
            models: [
              {
                modelId: "gpt-5.2",
                displayName: "GPT-5.2",
                isDefault: true,
                contextWindow: 200000,
                capabilities: ["文本"],
                reasoningEfforts: ["low", "high"],
              },
              {
                modelId: "gpt-5.2-mini",
                displayName: "GPT-5.2 Mini",
                isDefault: false,
                contextWindow: 128000,
                capabilities: ["文本"],
                reasoningEfforts: [],
              },
            ],
          },
          {
            id: "claude-host",
            kind: "host_managed" as const,
            displayName: "Claude 宿主账号",
            isDefault: false,
            models: [
              {
                modelId: "sonnet-managed",
                displayName: "Sonnet 托管",
                isDefault: false,
                contextWindow: 200000,
                capabilities: ["文本"],
                reasoningEfforts: [],
              },
            ],
          },
        ],
        defaultProvider: "openai",
        defaultModel: "gpt-5.2",
        customizable: true,
        source: "fixture",
      },
    }),
    advertisedModels: async () => ({
      ok: true as const,
      value: [
        {
          modelId: "session-model-a",
          displayName: "Session Model A",
          isDefault: true,
          capabilities: ["文本"],
          reasoningEfforts: [],
        },
      ],
    }),
    currentModel: async () => ({
      ok: true as const,
      value: {
        modelId: "session-model-a",
        displayName: "Session Model A",
        isDefault: true,
        capabilities: ["文本"],
        reasoningEfforts: [],
      },
    }),
    attachRepo: async (path, factoryIdValue) => {
      const repo: AttachedRepo = {
        repoHandle: "repo_console",
        displayName: path.split("/").pop() || "repo",
        defaultBranch: "main",
        headCommit: "cafebabe1234",
        ignoresMstar: true,
      };
      if (!mountedRepos.some((item) => item.repoHandle === repo.repoHandle)) mountedRepos.push(repo);
      repoBindings.set(repo.repoHandle, factoryIdValue ?? null);
      return { ok: true, value: repo };
    },
    verifyRepo: async (handle) => {
      const repo = mountedRepos.find((item) => item.repoHandle === handle);
      return repo ? { ok: true, value: repo } : { ok: false, code: "REPO_NOT_ATTACHED" };
    },
    detachRepo: async (handle) => {
      const index = mountedRepos.findIndex((item) => item.repoHandle === handle);
      if (index >= 0) mountedRepos.splice(index, 1);
      repoBindings.delete(handle);
      return { ok: true, value: { detached: true } };
    },
    listMountedRepos: () => [...mountedRepos],
    repoBindingFor: (handle) => repoBindings.get(handle) ?? null,
    listWorkers: async (request) => ({
      ok: true,
      value: {
        workers:
          request.factoryId === factories[0]?.id
            ? [
                {
                  address: "wk-1",
                  name: "看板主线",
                  state: "working",
                  labels: {
                    factory_id: request.factoryId,
                    order_id: "order-w",
                    cell_id: "cell-w",
                    dispatch_id: "order-w/cell-w/1",
                    session_role: "worker",
                    attempt_no: "1",
                    owner_app: "mstar-factory",
                    role: "pm",
                    harness: "Claude Code",
                    model: "claude-sonnet-4",
                    worktree: "feat/console-test",
                    worktree_handle: "wt_console_wk1",
                    preview_url: "http://127.0.0.1:4321/preview",
                    summary: "执行联调任务中",
                  },
                },
              ]
            : [],
      },
    }),
    handoffHeader: (factoryId) => ({
      sessionKey: `factory:${factoryId}`,
      revision: 3,
      headerText: "当前聚焦 Track V3 集成验证。",
      bytes: 128,
      sourceSequence: 12,
      updatedAt: "2026-12-26T00:00:00.000Z",
    }),
  };
  let getSceneSnapshot: (() => Promise<FactorySceneIR>) | undefined;
  const snapshotWithTakeover = async (): Promise<FactorySceneIR> => {
    takeoverSnapshotCalls.set(takeoverSnapshotCalls() + 1);
    if (takeoverSnapshotFail()) throw new Error("simulated scene snapshot failure");
    const factoryIdValue = factories[0]?.id ?? ("factory-1" as FactoryId);
    const effectiveTakingOver = takeoverSnapshotStale() ? true : snapshotTakingOver;
    return {
      schemaVersion: 1, generatedAtMs: Date.now(),
      machines: [{ id: "local", ownerLabel: "本机电脑", rawName: "local", kind: "local", status: "connected" }],
      factories: factories.map((factory) => ({ id: factory.id, name: factory.name, activeActorCount: 1, pendingDecisionCount: 0, takingOverCount: effectiveTakingOver ? 1 : 0 })),
      actors: [{
        id: `${factoryIdValue}:wk-1`, address: "wk-1", machineId: "local", factoryId: factoryIdValue,
        kind: "managed_orche", role: "orche", title: "看板主线", statusSummary: "执行联调任务中",
        state: effectiveTakingOver ? "taking_over" : "working", takingOver: effectiveTakingOver,
        createdMs: Date.now() - 125_000, updatedMs: Date.now(), hasMStarView: true,
      }],
      decisions: [], memories: [],
      summary: { activeFactories: factories.length, runningActors: effectiveTakingOver ? 0 : 1, externalActors: 0, pendingDecisions: 0, takingOverActors: effectiveTakingOver ? 1 : 0, blockedActors: 0, filteredNoiseCount: 0 },
    };
  };
  if (options?.withV08ThemeSnapshot === true) {
    getSceneSnapshot = async () => buildV08ThemeSwapSceneIR();
  } else if (options?.withFullP2Console === true) {
    getSceneSnapshot = async () => buildFullP2ConsoleSceneIR();
  } else if (options?.withSubPortOrderings === true) {
    getSceneSnapshot = async () => buildSubPortOrderingsSceneIR();
  } else if (options?.withCollabAliasScene === true) {
    const omitId = options.withoutAliasActorId;
    getSceneSnapshot = async () => {
      const ir = buildCollabAliasConsoleSceneIR();
      return {
        ...ir,
        actors: ir.actors.map((actor) => {
          const base = omitId !== undefined && actor.id === omitId ? { ...actor, alias: undefined } : actor;
          return actor.id === "c-harness"
            ? { ...base, ...(cHarnessFactoryId !== undefined ? { factoryId: cHarnessFactoryId } : {}) }
            : base;
        }),
      };
    };
  } else if (options?.withL2LoopSnapshot === true) {
    getSceneSnapshot = async () => {
      const settled = sameCardAckedOption !== null;
      return {
        schemaVersion: 1, generatedAtMs: Date.now(),
        machines: [{ id: "local", ownerLabel: "本机电脑", rawName: "local", kind: "local", status: "connected" }],
        factories: [{
          id: "factory-1", name: "多目录开工项目", repoHandle: "repo_alpha", repoDisplayName: "alpha",
          activeActorCount: 1, pendingDecisionCount: settled ? 0 : 1, takingOverCount: 0,
        }],
        actors: [{
          id: "actor-ops", address: "local/ops-lead", machineId: "local", factoryId: "factory-1",
          kind: "managed_orche", role: "orche", title: "发布工头", statusSummary: "等待拍板",
          alias: "ops-lead", state: "working", takingOver: false, createdMs: null, updatedMs: null, hasMStarView: false,
        }],
        decisions: settled ? [] : [{
          id: "dec-l2-loop", factoryId: "factory-1", actorId: "actor-ops",
          title: "确认发布窗口拍板", summary: "是否按方案发布",
          options: options.l2LoopScenario === "same-card-deferred" || options.l2LoopScenario === "stale-persist-view" || options.l2LoopScenario === "overlap-persist"
            ? [{ id: "approve", label: "同意发布" }, { id: "hold", label: "暂缓发布" }]
            : [{ id: "approve", label: "同意发布" }],
          createdMs: P2_CONSOLE_NOW,
          source: "outbox", targetAlias: "ops-lead", bundleId: "bundle-exact-1", key: "release-key", revision: 2,
        }],
        memories: [],
        summary: { activeFactories: 1, runningActors: 1, externalActors: 0, pendingDecisions: settled ? 0 : 1, takingOverActors: 0, blockedActors: 0, filteredNoiseCount: 0 },
      };
    };
  } else if (options?.withDecisionSceneSnapshot === true) {
    getSceneSnapshot = async () => ({
      schemaVersion: 1, generatedAtMs: Date.now(), machines: [], factories: [], actors: [],
      decisions: [{
        id: "dec-snapshot-1", title: "快照拍板事项", summary: "来自真实场景快照",
        options: [{ id: "approve", label: "同意" }], createdMs: Date.now(), bundleId: "bundle-abc", prRef: "#42",
      }],
      memories: [],
      summary: { activeFactories: 0, runningActors: 0, externalActors: 0, pendingDecisions: 1, takingOverActors: 0, blockedActors: 0, filteredNoiseCount: 0 },
    });
  } else if (options?.withMindSnapshot === true) {
    getSceneSnapshot = async () => ({
      schemaVersion: 1, generatedAtMs: Date.now(),
      machines: [{ id: "local", ownerLabel: "本机电脑", rawName: "local", kind: "local", status: "connected" }],
      factories: factories.map((factory) => ({ id: factory.id, name: factory.name, activeActorCount: 0, pendingDecisionCount: 0, takingOverCount: 0 })),
      actors: [], decisions: [],
      memories: [{
        scope: "hub", label: "mind:hub",
        rev: hubMindState.records.length + hubMindState.candidates.length,
        rememberedCount: hubMindState.records.length,
        pendingCount: hubMindState.candidates.filter((candidate) => candidate.status === "pending").length,
        notes: hubMindState.records.slice(0, 5).map((record) => record.slice(0, 200)),
        candidates: hubMindState.candidates.map((candidate) => ({
          id: candidate.id, scope: "hub", summary: candidate.text, kind: candidate.kind,
          principal: candidate.principal, source: candidate.source, status: candidate.status,
        })),
        liveConnected: true,
      }],
      summary: { activeFactories: factories.length, runningActors: 0, externalActors: 0, pendingDecisions: 0, takingOverActors: 0, blockedActors: 0, filteredNoiseCount: 0 },
    });
  } else if (options?.withPrefixExternalSnapshot === true) {
    getSceneSnapshot = async () => ({
      schemaVersion: 1, generatedAtMs: Date.now(),
      machines: [{ id: "local", ownerLabel: "本机电脑", rawName: "local", kind: "local", status: "connected" }],
      factories: [], actors: [prefixExternalActor], decisions: [], memories: [],
      summary: { activeFactories: 0, runningActors: 1, externalActors: 1, pendingDecisions: 0, takingOverActors: 0, blockedActors: 0, filteredNoiseCount: 0 },
    });
  } else if (options?.withTakeoverSnapshot === true) {
    getSceneSnapshot = snapshotWithTakeover;
  }
  const hub = Object.assign(hubBase, {
    getHcTerminalDetail: async (address: string) => ({
      ok: true as const,
      value: {
        address,
        created_ms: Date.now() - 125_000,
        finished_ms: null,
        status_ms: null,
        foreground: null,
        labels: {},
        keep: true,
        title: address,
      },
    }),
    worktreeStatus: async (handle: string) => ({
      ok: true as const,
      value: {
        text: handle === "wt_console_wk1" ? " M src/console-worker.ts\n?? src/console-worker.test.ts" : "",
      },
    }),
    diffSummary: async () => ({
      ok: true as const,
      value: { statText: "src/console-worker.ts | 12 +++++++++---" },
    }),
    readWorker: async (request: { readonly address: string }) => ({
      ok: true as const,
      value: { text: `[${request.address}] 正在核对原子写入逻辑\n[${request.address}] 幂等重放检查通过` },
    }),
    setTakingOver: async (actorId: string, takingOver: boolean) => {
      if (takingOver && takeoverReject()) {
        throw new Error("simulated hub setTakingOver failure");
      }
      if (takingOver && takeoverRefuse()) {
        return { ok: false as const, code: "IO_FAILED" as const };
      }
      snapshotTakingOver = takingOver;
      takeoverHubLog.set([...takeoverHubLog(), `${actorId}:${takingOver ? "on" : "off"}`]);
      return { ok: true as const, value: { actorId, takingOver } };
    },
    getLatestRefusal: () => latestRefusal(),
    clearLatestRefusal: () => {
      clearedRefusalCount.set(clearedRefusalCount() + 1);
      latestRefusal.set(null);
    },
    ...(getSceneSnapshot !== undefined ? { getSceneSnapshot } : {}),
    ...(options?.withSceneEvents === true ||
    options?.withCollabAliasScene === true ||
    options?.withSubPortOrderings === true ||
    options?.withDecisionSceneSnapshot === true ||
    options?.withTakeoverSnapshot === true ||
    options?.withV08ThemeSnapshot === true ||
    options?.withL2LoopSnapshot === true
      ? {
          subscribeSceneEvents: (listener: (event: SceneEventIR) => void) => {
            sceneListeners.add(listener);
            sceneSubTotal += 1;
            const count = sceneSubTotal;
            queueMicrotask(() => sceneSubCount.set(count));
            return () => {
              sceneListeners.delete(listener);
              sceneUnsubTotal += 1;
              const nextUnsub = sceneUnsubTotal;
              queueMicrotask(() => sceneUnsubCount.set(nextUnsub));
            };
          },
          emitTestSceneEvent: (event: SceneEventIR) => {
            for (const listener of sceneListeners) listener(event);
          },
        }
      : {}),
  });
  if (options?.withCollabAliasScene === true) {
    Object.assign(hub, {
      sendToAlias: async (input: { readonly alias: string; readonly text: string }) => {
        collabLog.set([...collabLog(), `send:${input.alias}:${input.text}`]);
        if (input.alias === "harness" && !adoptedAliases.has("harness")) {
          return { ok: false as const, code: "UNADOPTED_EXTERNAL" as const };
        }
        if (input.alias === "vps-relay") return { ok: false as const, code: "TAKING_OVER" as const };
        if (input.alias === "ghost") return { ok: false as const, code: "UNKNOWN_ALIAS" as const };
        if (input.alias === "dup") return { ok: false as const, code: "AMBIGUOUS_ALIAS" as const };
        if (input.alias === "io-fail") return { ok: false as const, code: "IO_FAILED" as const };
        if (input.alias === "missing-label") return { ok: false as const, code: "WORKER_NOT_FOUND" as const };
        const address =
          input.alias === "mindcore"
            ? "local/hc-mind-3"
            : input.alias === "harness"
              ? "local/hc-hub-4"
              : "local/hc-orche-1";
        const exchangeId = `ex-${input.alias}-${Date.now()}`;
        for (const listener of sceneListeners) {
          listener({
            id: `hub-send-${exchangeId}`,
            kind: "exchange_observed",
            occurredAtMs: Date.now(),
            actorId: "hub-chief",
            fromActorId: "hub-chief",
            toActorId: address,
            relatedActorId: address,
            exchangeId,
            exchangeKind: "task",
            protocol: "chief_route",
          });
        }
        return {
          ok: true as const,
          value: {
            sent: true,
            exchangeId,
            actorId: address,
            alias: input.alias,
          },
        };
      },
      adoptExternalActor: async (input: {
        readonly address: string;
        readonly alias?: string;
        readonly factoryId?: string;
      }) => {
        const alias = input.alias ?? input.address;
        adoptedAliases.add(alias);
        if (input.factoryId !== undefined) {
          cHarnessFactoryId = input.factoryId.trim() === "" ? undefined : input.factoryId;
        }
        collabLog.set([
          ...collabLog(),
          `adopt:${alias}:factoryId=${input.factoryId === undefined ? "omit" : JSON.stringify(input.factoryId)}`,
        ]);
        return { ok: true as const, message: "已认领" };
      },
      upsertActorIdentity: async (input: {
        readonly actorId?: string;
        readonly alias?: string;
        readonly duty?: string;
        readonly factoryId?: string;
      }) => {
        if (input.actorId === "c-harness" && input.factoryId !== undefined) {
          cHarnessFactoryId = input.factoryId.trim() === "" ? undefined : input.factoryId;
        }
        collabLog.set([
          ...collabLog(),
          `identity:${input.actorId ?? ""}:${input.alias ?? ""}:${input.duty ?? ""}:factoryId=${input.factoryId === undefined ? "omit" : JSON.stringify(input.factoryId)}`,
        ]);
        return { ok: true as const, message: "已保存身份" };
      },
      listActorExchanges: async (filter?: { readonly actorId?: string; readonly limit?: number }) => {
        collabLog.set([...collabLog(), `list:${filter?.actorId ?? "all"}:${String(filter?.limit ?? 0)}`]);
        const rows =
          filter?.actorId !== undefined
            ? COLLAB_ALIAS_FULL_EXCHANGES.filter(
                (row) => row.fromActorId === filter.actorId || row.toActorId === filter.actorId,
              )
            : COLLAB_ALIAS_FULL_EXCHANGES;
        return rows.slice(0, filter?.limit ?? 500);
      },
      getHcLabelSyncEnabled: () => collabHcLabelSync,
      setHcLabelSyncEnabled: async (enabled: boolean) => {
        collabHcLabelSync = enabled;
        collabLog.set([...collabLog(), `hc-sync:${String(enabled)}`]);
        return enabled;
      },
    });
  }
  if (options?.withMultiRepoLaunch === true) {
    Object.assign(hub, {
      launchFactoryOrche: async (input: { readonly factoryId: FactoryId; readonly repoHandle?: string; readonly task: string }) => {
        collabLog.set([
          ...collabLog(),
          `launch:${input.factoryId}:${input.repoHandle ?? "none"}:${input.task}`,
        ]);
        return { ok: true as const, status: "started" };
      },
    });
  }
  if (options?.withL2LoopSnapshot === true) {
    const viewDecide = (request: {
      readonly bundle: string;
      readonly option?: string;
      readonly humanConfirmed?: boolean;
      readonly source?: string;
    }) => {
      collabLog.set([
        ...collabLog(),
        `view-decide:${request.bundle}:${String(request.humanConfirmed)}:${String(request.source)}`,
        ...(options.l2LoopScenario === "stale-persist-view" || options.l2LoopScenario === "overlap-persist"
          ? [`view-option:${request.option}`]
          : []),
      ]);
      if (options.l2LoopScenario === "stale-persist-view" || options.l2LoopScenario === "overlap-persist") {
        return new Promise<{ ok: true; data: { recorded: boolean } }>((resolve) => {
          releaseStalePersistView = () => resolve({ ok: true, data: { recorded: true } });
        });
      }
      return Promise.resolve({ ok: true as const, data: { recorded: true } });
    };
    let viewDecidedOnce = false;
    Object.assign(hub, {
      acknowledgeDecision: async (input: {
        readonly decisionId: string;
        readonly optionId: string;
        readonly source: "outbox" | "alarm" | "mstar_view";
        readonly targetActorId?: string;
      }) => {
        if (options.l2LoopScenario === "stale-persist-view" || options.l2LoopScenario === "overlap-persist") {
          await viewDecide({
            bundle: "bundle-exact-1",
            option: input.optionId,
            humanConfirmed: true,
            source: "owner_click",
          });
        } else if (options.l2LoopScenario === "deferred-retry") {
          if (!viewDecidedOnce) {
            viewDecidedOnce = true;
            await viewDecide({
              bundle: "bundle-exact-1",
              option: input.optionId,
              humanConfirmed: true,
              source: "owner_click",
            });
          }
        } else if (options.l2LoopScenario === "same-card-deferred") {
          await viewDecide({
            bundle: "bundle-exact-1",
            option: input.optionId,
            humanConfirmed: true,
            source: "owner_click",
          });
        }
        l2AckCallCount += 1;
        collabLog.set([
          ...collabLog(),
          `ack:${input.decisionId}:${input.optionId}:${input.source}:${input.targetActorId ?? "none"}#${l2AckCallCount}`,
        ]);
        if (options.l2LoopScenario === "same-card-deferred" || options.l2LoopScenario === "overlap-persist") {
          const ackSeq = l2AckCallCount;
          // shortcut: Promise.withResolvers is unavailable under lib ES2023, upgrade: lib >= es2024.
          let resolve!: (value: SameCardAckReceipt) => void;
          const deferred = new Promise<SameCardAckReceipt>((res) => { resolve = res; });
          sameCardAckResolvers.push(resolve);
          const receipt = await deferred;
          if (receipt.acknowledged) sameCardAckedOption = input.optionId;
          setTimeout(() => {
            collabLog.set([...collabLog(), `ack-settled:${input.optionId}#${ackSeq}`]);
          }, 0);
          return receipt;
        }
        if (options.l2LoopScenario === "view-fail-delivered") {
          return {
            ok: false, acknowledged: true, deliveredToOrche: true,
            deliveryCode: "MSTAR_VIEW_DECIDE_FAILED", message: "已落账并送达；MStar View 回写失败",
          };
        }
        if (options.l2LoopScenario === "stale-persist-view") {
          sameCardAckedOption = input.optionId;
          return { ok: true, acknowledged: true, deliveredToOrche: true, message: "已落账并送达" };
        }
        if (l2AckCallCount === 1) {
          return {
            ok: true, acknowledged: true, deliveredToOrche: false,
            deliveryCode: "TAKING_OVER", message: "已落账；接管中暂缓发送",
          };
        }
        if (l2AckCallCount === 2) {
          return {
            ok: false, acknowledged: false, deliveredToOrche: false,
            deliveryCode: "IO_FAILED", message: "回流消息发送失败",
          };
        }
        return { ok: true, acknowledged: true, deliveredToOrche: true, message: "已落账并送达" };
      },
      mstarViewBridge: {
        decide: viewDecide,
      },
    });
  }
  if (options?.withoutChiefSend === true) {
    delete (hub as unknown as Record<string, unknown>).sendChiefMessage;
  }
  Object.defineProperties(hub, {
    steerChief: {
      configurable: true,
      enumerable: true,
      get: () => (refusalSteerMode() === "chief" ? fakeSteerChief : undefined),
    },
    steerActor: {
      configurable: true,
      enumerable: true,
      get: () => (refusalSteerMode() === "actor" ? fakeSteerActor : undefined),
    },
  });
  return hub as unknown as SingleProcessHub;
}

const initialMinds: Readonly<Record<string, MindcoreNodeSnapshot>> = {
  "factory-1": {
    id: "mind:factory-1", factoryId: "factory-1", label: "Mindcore · factory:factory-1",
    rev: 2, cognitionCount: 1, cognitionNotes: ["已锁定 Layout 3a 与 64×64 桌宠上限"],
    candidates: [{ id: "cand-1", principal: "worker:wk-1", source: "hc:wk-1", kind: "decision", text: "保留窄屏单主区折叠横幅", status: "pending" }],
    liveConnected: false,
  },
};

const switcherClient: AgentsHubEngineClient = {
  discover: async () => ({
    runtimes: [
      { handle: "rt-claude", entry: "claude" },
      { handle: "rt-codex", entry: "codex" },
      { handle: "rt-dsh", entry: "dsh" },
    ],
    notInstalled: [], untrusted: [], probeFailed: [],
    adaptations: [
      { entry: "claude", supportedProfiles: ["agentic"], catalogTier: "unavailable" },
      { entry: "codex", supportedProfiles: ["agentic"], catalogTier: "default_only" },
      { entry: "dsh", supportedProfiles: ["agentic"], catalogTier: "default_only" },
    ],
  }),
  probeFor: async (runtime) => {
    if (runtime.entry === "codex") throw { code: "HOST_AUTH_UNAVAILABLE", message: "fixture auth" };
    return {};
  },
  close: async () => {},
};

const liveHub = signal<SingleProcessHub | null>(createFakeHub());
const sceneRendererIdOverride = signal<SceneRendererId | undefined>(undefined);
let unregisterV08Theme: (() => void) | null = null;

function switchHub(options: Parameters<typeof createFakeHub>[0], factoryName?: string): void {
  resetCollabState();
  const next = createFakeHub(options);
  if (factoryName === undefined) {
    liveHub.set(next);
  } else {
    void next.createFactory(factoryName).then(() => liveHub.set(next));
  }
}
const baseTestPorts = createDefaultV3Ports({
  hub: null,
  initialTemplates: createDefaultWorkTemplateSnapshot(),
  initialMinds,
});

const buildTestPorts = (withOpenUrl: boolean): V3UiPorts => {
  const hubPortsByHub = new WeakMap<SingleProcessHub, V3UiPorts>();
  const hubPortsFor = (hub: SingleProcessHub): V3UiPorts => {
    let hubPorts = hubPortsByHub.get(hub);
    if (hubPorts === undefined) {
      hubPorts = createDefaultV3Ports({
        hub,
        initialTemplates: createDefaultWorkTemplateSnapshot(),
        initialMinds,
      });
      hubPortsByHub.set(hub, hubPorts);
    }
    return hubPorts;
  };
  const hubAwareMindcore = (): V3UiPorts["mindcore"] => {
    const hub = liveHub();
    return hub === null ? baseTestPorts.mindcore : hubPortsFor(hub).mindcore;
  };
  const base: V3UiPorts = {
    ...baseTestPorts,
    mstarView: {
      open: async (request) => {
        pushExitLog(`预览桥:${request.nodeId}`);
        if (mstarShouldFail()) {
          return { ok: false, connected: false, persisted: false, message: "预览服务暂不可用" };
        }
        return {
          ok: true,
          connected: true,
          persisted: false,
          url: `http://127.0.0.1:4321/view/${request.factoryId}/${request.nodeId}`,
          message: "预览链接已就绪",
        };
      },
      recordDecision: (request) => {
        const hub = liveHub();
        return hub === null
          ? baseTestPorts.mstarView.recordDecision(request)
          : hubPortsFor(hub).mstarView.recordDecision(request);
      },
    },
    herdr: {
      focus: async (request) => {
        pushExitLog(`聚焦终端:${request.address}`);
        if (!herdrShouldSucceed()) {
          return baseTestPorts.herdr.focus(request);
        }
        return { ok: true, connected: true, persisted: true, message: "已切换到目标工作现场" };
      },
    },
    mindcore: {
      ...baseTestPorts.mindcore,
      review: (factoryId, candidateId, action) => hubAwareMindcore().review(factoryId, candidateId, action),
      absorbAll: (factoryId) => hubAwareMindcore().absorbAll(factoryId),
      adoptPreview: async (targetFactoryId, sourceFactoryId) => {
        pushExitLog(`预览源:${targetFactoryId}->${sourceFactoryId}`);
        return {
          ok: true,
          connected: true,
          persisted: false,
          message: "已读取可同步经验预览",
          preview: {
            sourceMindId: `mind:${sourceFactoryId}`,
            records: [
              { id: "rec-sync-1", kind: "record", text: "跨项目复用提交前自检约定" },
              { id: "ent-sync-2", kind: "entry", text: "共享发布检查清单" },
            ],
          },
        };
      },
      adopt: async (targetFactoryId, sourceMindId, item) => {
        const itemId = item.recordId ?? item.entryId ?? "none";
        pushExitLog(`采纳条目:${targetFactoryId}:${itemId}`);
        return { ok: true, connected: true, persisted: true, message: "已同步一条经验到当前项目" };
      },
    },
    hcObservation: {
      listAllHcTerminals: async () => {
        hcListCalls.set(hcListCalls() + 1);
        return {
          ok: true,
          machines: [{ name: "local", state: "connected" }],
          terminals: [
            { address: "wk-1", name: "看板主线", state: "running", where: "local" },
            ...(externalTerminalEnabled()
              ? [
                  {
                    address: "ext-term-1",
                    name: "外部联调终端",
                    state: "working",
                    where: "local",
                  },
                ]
              : []),
          ],
          message: "已读取终端观测",
        };
      },
      getHcTerminalDetail: async () => ({ ok: true, createdMs: Date.now() - 125_000, message: "已读取详情" }),
      listHerdrTemplates: async () => ({
        ok: true,
        templates: [{ name: "review-checklist", content: "核对测试与回滚方案" }],
        message: "已读取接管模板",
      }),
    },
  };
  if (!withOpenUrl) {
    const { openUrl: _omitted, ...rest } = base;
    return rest;
  }
  return {
    ...base,
    openUrl: {
      open: async (url) => {
        pushExitLog(`开链:${url}`);
        if (openUrlShouldFail()) {
          return { ok: false, connected: false, persisted: false, message: "打开外部链接失败，未获得系统权限" };
        }
        return { ok: true, connected: true, persisted: true, message: "已在浏览器打开在线预览" };
      },
    },
  };
};

const portsWithOpenUrl = buildTestPorts(true);
const portsWithoutOpenUrl = buildTestPorts(false);

let savedHub: SingleProcessHub | null = null;
const petVisible = signal(true);
const hubRetryCount = signal(0);
const consoleShortcutState = signal<"pending" | "registered" | "unavailable">("registered");
const petShortcutState = signal<"pending" | "registered" | "unavailable">("registered");
const consoleShortcutRetryCount = signal(0);
const petShortcutRetryCount = signal(0);

const consoleEngineName = signal("Claude Code");
const switcherOpen = signal(false);
const engineAlert = signal<string | null>(
  engineAlertFor("claude", {
    entry: "claude",
    available: false,
    catalogTier: "unavailable",
    reason: "missing",
  }),
);
const modelSelection = signal<ExternalBrainModelPreference | null>(null);
const assistantName = signal(DEFAULT_ASSISTANT_NAME);
const measuredHeights = signal<readonly number[]>([]);
const login = signal<LoginState>("off");
const updaterState = signal<UpdaterState>({
  status: "idle",
  lock: null,
  updateVersion: null,
  received: null,
  total: null,
  code: null,
  reason: null,
  rollback: null,
  recovery: null,
  recoveryCode: null,
  recoveryReason: null,
});

const HARNESS_BUTTONS: readonly {
  readonly testID: string;
  readonly label: string;
  readonly onPress: () => void;
}[] = [
  { testID: "harness-herdr-ok", label: "接", onPress: () => herdrShouldSucceed.set(!herdrShouldSucceed()) },
  { testID: "harness-takeover-refuse", label: "拒", onPress: () => takeoverRefuse.set(!takeoverRefuse()) },
  { testID: "harness-takeover-reject", label: "抛", onPress: () => takeoverReject.set(!takeoverReject()) },
  { testID: "harness-prefix-external", label: "缀", onPress: () => switchHub({ withPrefixExternalSnapshot: true }, "前缀冲突工厂") },
  { testID: "harness-external-terminals", label: "外", onPress: () => { externalTerminalEnabled.set(true); switchHub({}, "外部观察工厂"); } },
  { testID: "harness-openurl-fail", label: "败", onPress: () => openUrlShouldFail.set(true) },
  { testID: "harness-openurl-ok", label: "成", onPress: () => openUrlShouldFail.set(false) },
  { testID: "harness-no-openurl", label: "缺", onPress: () => omitOpenUrl.set(!omitOpenUrl()) },
  { testID: "harness-mstar-fail", label: "桥", onPress: () => mstarShouldFail.set(!mstarShouldFail()) },
  { testID: "harness-hub-null", label: "断", onPress: () => { if (liveHub() !== null) { savedHub = liveHub(); liveHub.set(null); } } },
  { testID: "harness-hub-restore", label: "续", onPress: () => { if (savedHub !== null) { liveHub.set(savedHub); savedHub = null; } } },
  { testID: "harness-scene-hub", label: "景", onPress: () => switchHub({ withSceneEvents: true }, "场景工厂") },
  { testID: "harness-takeover-snapshot-stale", label: "旧", onPress: () => takeoverSnapshotStale.set(!takeoverSnapshotStale()) },
  { testID: "harness-takeover-snapshot-fail", label: "败", onPress: () => takeoverSnapshotFail.set(!takeoverSnapshotFail()) },
  { testID: "harness-takeover-snapshot", label: "接", onPress: () => switchHub({ withTakeoverSnapshot: true }, "接管快照工厂") },
  { testID: "harness-mind-hub", label: "心", onPress: () => switchHub({ withMindSnapshot: true }, "心智工厂") },
  { testID: "harness-emit-v08-event", label: "事", onPress: () => { (liveHub() as unknown as { emitTestSceneEvent?: (event: SceneEventIR) => void } | null)?.emitTestSceneEvent?.(V08_THEME_EVENT); } },
  { testID: "harness-collab-alias", label: "别", onPress: () => switchHub({ withCollabAliasScene: true }) },
  { testID: "harness-collab-no-alias", label: "缺别", onPress: () => switchHub({ withCollabAliasScene: true, withoutAliasActorId: "c-mind" }) },
  { testID: "harness-collab-sub-ports", label: "端", onPress: () => switchHub({ withCollabAliasScene: true, withSubPortOrderings: true }) },
  {
    testID: "harness-emit-hub-chief", label: "脉",
    onPress: () => {
      (liveHub() as unknown as { emitTestSceneEvent?: (event: SceneEventIR) => void } | null)?.emitTestSceneEvent?.({
        id: `se-hub-chief-${Date.now()}`,
        kind: "exchange_observed",
        occurredAtMs: Date.now(),
        actorId: "hub-chief",
        fromActorId: "hub-chief",
        toActorId: "local/hc-mind-3",
        relatedActorId: "local/hc-mind-3",
        exchangeId: `se-ex-${Date.now()}`,
        exchangeKind: "task",
        protocol: "chief_route",
      });
    },
  },
  { testID: "harness-scene-decision-hub", label: "决", onPress: () => switchHub({ withDecisionSceneSnapshot: true }, "快照决策工厂") },
  { testID: "harness-multi-repo-launch", label: "多工", onPress: () => switchHub({ withMultiRepoLaunch: true }) },
  { testID: "harness-l2-ack-retry", label: "拍重", onPress: () => switchHub({ withL2LoopSnapshot: true, l2LoopScenario: "deferred-retry" }) },
  { testID: "harness-l2-view-warn", label: "拍警", onPress: () => switchHub({ withL2LoopSnapshot: true, l2LoopScenario: "view-fail-delivered" }) },
  { testID: "harness-l2-same-card", label: "同卡", onPress: () => switchHub({ withL2LoopSnapshot: true, l2LoopScenario: "same-card-deferred" }) },
  { testID: "harness-l2-stale-persist", label: "滞写", onPress: () => switchHub({ withL2LoopSnapshot: true, l2LoopScenario: "stale-persist-view" }) },
  { testID: "harness-l2-overlap-persist", label: "重确", onPress: () => switchHub({ withL2LoopSnapshot: true, l2LoopScenario: "overlap-persist" }) },
  {
    testID: "harness-l2-release-view", label: "放写",
    onPress: () => {
      releaseStalePersistView?.();
      releaseStalePersistView = null;
    },
  },
  {
    testID: "harness-l2-ack-fail", label: "败回",
    onPress: () => {
      sameCardAckResolvers.shift()?.({
        ok: false, acknowledged: false, deliveredToOrche: false, deliveryCode: "IO_FAILED", message: "回流消息发送失败",
      });
    },
  },
  {
    testID: "harness-l2-ack-ok", label: "成回",
    onPress: () => {
      sameCardAckResolvers.shift()?.({
        ok: true, acknowledged: true, deliveredToOrche: true, message: "已落账并送达",
      });
    },
  },
  {
    testID: "harness-emit-collab", label: "协",
    onPress: () => {
      (liveHub() as unknown as { emitTestSceneEvent?: (event: SceneEventIR) => void } | null)?.emitTestSceneEvent?.({ id: `se-collab-${Date.now()}`, kind: "actors_collaborating", occurredAtMs: Date.now() });
    },
  },
  {
    testID: "harness-emit-deliverable", label: "喜",
    onPress: () => {
      (liveHub() as unknown as { emitTestSceneEvent?: (event: SceneEventIR) => void } | null)?.emitTestSceneEvent?.({ id: `se-deliver-${Date.now()}`, kind: "deliverable_ready", occurredAtMs: Date.now() });
    },
  },
  { testID: "harness-hub-fail", label: "坏", onPress: () => { liveHub.set(createFakeHub({ failWhenReady: true })); } },
  { testID: "harness-hub-ready", label: "好", onPress: () => { savedHub = null; liveHub.set(createFakeHub()); } },
  { testID: "harness-no-chief-send", label: "无主", onPress: () => { savedHub = null; liveHub.set(createFakeHub({ withoutChiefSend: true })); } },
  { testID: "harness-plain-list", label: "列", onPress: () => { sceneRendererIdOverride.set(sceneRendererIdOverride() === "plain-list" ? undefined : "plain-list"); } },
  { testID: "harness-alert-clear", label: "清", onPress: () => engineAlert.set(null) },
  { testID: "harness-alert-missing", label: "失", onPress: () => engineAlert.set("引擎不可用 reason=missing") },
  { testID: "harness-alert-untrusted", label: "信", onPress: () => engineAlert.set("引擎不可用 reason=untrusted") },
  { testID: "harness-shortcut-unavailable", label: "键失", onPress: () => { consoleShortcutState.set("unavailable"); petShortcutState.set("unavailable"); } },
  { testID: "harness-shortcut-registered", label: "键好", onPress: () => { consoleShortcutState.set("registered"); petShortcutState.set("registered"); } },
  { testID: "harness-inject-refusal", label: "限", onPress: () => latestRefusal.set({ code: "RATE_LIMITED", retryable: true, message: "上游服务限流，可稍后重试" }) },
  { testID: "harness-inject-refusal-dispatched", label: "派", onPress: () => latestRefusal.set({ code: "RATE_LIMITED", retryable: true, promptDispatched: true, message: "上游限流但提示已派发" }) },
  { testID: "harness-inject-refusal-nonretryable-rl", label: "停", onPress: () => latestRefusal.set({ code: "RATE_LIMITED", retryable: false, message: "上游限流暂不可自动重试" }) },
  { testID: "harness-console-fail", label: "败", onPress: () => consoleSendFail.set(!consoleSendFail()) },
  { testID: "harness-steer-chief", label: "主", onPress: () => refusalSteerMode.set("chief") },
  { testID: "harness-steer-actor", label: "员", onPress: () => refusalSteerMode.set("actor") },
];

function mountConsole(fullCapture: boolean, withV08Theme = false) {
  if (fullCapture) {
    liveHub.set(createFakeHub({ withFullP2Console: true }));
    engineAlert.set(null);
  }
  if (withV08Theme) {
    liveHub.set(createFakeHub({ withV08ThemeSnapshot: true }));
    engineAlert.set(null);
    const customTheme: SceneRenderer = {
      id: V08_THEME_ID,
      label: "v0.8 IR 捕获主题",
      Component: V08ThemeCaptureCanvas,
      render: (ir, events, actions, detailMode) => (
        <V08ThemeCaptureCanvas ir={ir} events={events} actions={actions} detailMode={detailMode} />
      ),
    };
    unregisterV08Theme = registerSceneRenderer(customTheme);
    sceneRendererIdOverride.set(V08_THEME_ID);
  }
  mount(() => (
  <Window
    id="console"
    title="ForemanConsole test"
    defaultSize={fullCapture ? { width: 1600, height: 1000 } : { width: 1360, height: 860 }}
    minSize={{ width: 720, height: 560 }}
  >
    <View class="relative h-full w-full">
      <ForemanConsole
        petVisible={petVisible}
        onTogglePet={() => petVisible.set(!petVisible())}
        hub={liveHub()}
        ports={omitOpenUrl() ? portsWithoutOpenUrl : portsWithOpenUrl}
        assistantName={assistantName()}
        onRenameAssistant={(next) => assistantName.set(next)}
        engineName={consoleEngineName()}
        modelSummary={describeModelPreference(modelSelection(), consoleEngineName())}
        onRetryHub={() => hubRetryCount.set(hubRetryCount() + 1)}
        consoleShortcutState={consoleShortcutState}
        petShortcutState={petShortcutState}
        onRetryConsoleShortcut={() => consoleShortcutRetryCount.set(consoleShortcutRetryCount() + 1)}
        onRetryPetShortcut={() => petShortcutRetryCount.set(petShortcutRetryCount() + 1)}
        catalogTier="catalog"
        modelSelection={modelSelection()}
        onSelectModel={(pref) => modelSelection.set(pref)}
        login={login}
        onToggleLogin={() => login.set(login() === "off" ? "on" : "off")}
        updater={{
          updater: updaterState,
          onCheckUpdate: () => {},
          onDownloadUpdate: () => {},
          onRestartToUpdate: () => {},
          onSettleUpdate: () => {},
          onWithdrawUpdate: () => {},
        }}
        onChangeEngine={() => {}}
        onMeasureContent={(height) => measuredHeights.set([...measuredHeights(), height])}
        engineAlert={engineAlert()}
        engineSwitcherOpen={switcherOpen}
        onOpenEngineSwitcher={() => switcherOpen.set(true)}
        onCancelEngineSwitcher={() => switcherOpen.set(false)}
        onApplyEngine={(entry) => {
          consoleEngineName.set(agentName(entry));
          modelSelection.set(null);
          switcherOpen.set(false);
          const names = (liveHub()?.listFactories() ?? []).map((factory) => factory.name);
          liveHub.set(null);
          setTimeout(() => {
            const next = createFakeHub();
            void Promise.all(names.map((name) => next.createFactory(name))).then(() => {
              liveHub.set(next);
            });
          }, 50);
        }}
        engineSwitcherClient={switcherClient}
        sceneRendererId={sceneRendererIdOverride()}
      />
      {withV08Theme ? (
        <>
          <Text
            testID="w2-theme-registry-probe"
            style={{ position: "absolute", left: 8, bottom: 44, zIndex: 9999 }}
            class="text-(length:--text-label) text-ink-faint"
          >
            {`${sceneRendererIdOverride() ?? "default"}:${sceneRendererById(V08_THEME_ID).id}`}
          </Text>
          {sceneRendererIdOverride() !== undefined ? (
            <Button
              testID="w2-unregister-theme"
              accessibilityLabel="注销自定义主题并恢复默认"
              onPress={() => {
                unregisterV08Theme?.();
                unregisterV08Theme = null;
                sceneRendererIdOverride.set(undefined);
              }}
              style={{ position: "absolute", left: 8, bottom: 64, zIndex: 9999 }}
              class="rounded-(--radius-sm) border border-edge bg-surface-raised px-2 py-1"
            >
              <Text class="text-(length:--text-label) text-ink">恢复默认主题</Text>
            </Button>
          ) : null}
        </>
      ) : null}
      <Text
        testID="exit-port-log"
        style={{ position: "absolute", left: 0, bottom: 22, width: 220, opacity: 0, pointerEvents: "none" }}
        class="text-(length:--text-label) text-ink-faint"
      >
        {`${exitLog().join(" ")} ${takeoverHubLog().map((item) => `同步态:${item}`).join(" ")} 终端数:${hcListCalls()} 订阅:${sceneSubCount()}/${sceneUnsubCount()} 快照:${takeoverSnapshotCalls()}`}
      </Text>
      <Text
        testID="probe-pet-visible"
        style={{ position: "absolute", left: 0, bottom: 66, opacity: 0, pointerEvents: "none" }}
        class="text-(length:--text-label) text-ink-faint"
      >
        {`petVisible:${petVisible()}`}
      </Text>
      <Text
        testID="probe-refusal-state"
        style={{ position: "absolute", left: 0, bottom: 0, opacity: 0, pointerEvents: "none" }}
        class="text-(length:--text-label) text-ink-faint"
      >
        {`cleared:${clearedRefusalCount()} live:${latestRefusal() === null ? 0 : 1}`}
      </Text>
      <Text
        testID="probe-console-send-log"
        style={{ position: "absolute", left: 240, bottom: 0, opacity: 0, pointerEvents: "none" }}
        class="text-(length:--text-label) text-ink-faint"
      >
        {`${consoleSendLog().length}|${consoleSendLog().join(",")}`}
      </Text>
      <Text
        testID="probe-hub-retry-log"
        style={{ position: "absolute", left: 240, bottom: 88, opacity: 0, pointerEvents: "none" }}
        class="text-(length:--text-label) text-ink-faint"
      >
        {`hubRetry:${hubRetryCount()} consoleRetry:${consoleShortcutRetryCount()} petRetry:${petShortcutRetryCount()} consoleState:${consoleShortcutState()} petState:${petShortcutState()}`}
      </Text>
      <Text
        testID="probe-steer-log"
        style={{ position: "absolute", left: 480, bottom: 0, opacity: 0, pointerEvents: "none" }}
        class="text-(length:--text-label) text-ink-faint"
      >
        {`${refusalSteerLog().length}|${refusalSteerLog().join(",")}`}
      </Text>
      <Text
        testID="probe-collab-log"
        style={{ position: "absolute", left: 720, bottom: 0, opacity: 0, pointerEvents: "none" }}
        class="text-(length:--text-label) text-ink-faint"
      >
        {collabLog().join(" ")}
      </Text>
      {fullCapture ? null : (
        <View class="absolute bottom-0 left-0 flex-row items-center gap-0.5 bg-surface-raised">
          {HARNESS_BUTTONS.map((item) => (
            <Button testID={item.testID} onPress={item.onPress} class="h-4 w-4 items-center justify-center">
              <Text class="text-(length:--text-label) text-ink">{item.label}</Text>
            </Button>
          ))}
        </View>
      )}
      {measuredHeights().includes(560) ? (
        <View
          testID="measure-560-seen"
          style={{ pointerEvents: "none" }}
          class="absolute right-0 bottom-0 h-1 w-1"
        />
      ) : null}
    </View>
  </Window>
  ));
}

Promise.all([
  Storage.getItem("mstar.p2.fullConsoleCapture"),
  Storage.getItem("mstar.w2.sceneRendererId"),
])
  .then(([fullCapture, rendererId]) => mountConsole(fullCapture === "1", rendererId === V08_THEME_ID))
  .catch(() => mountConsole(false));
