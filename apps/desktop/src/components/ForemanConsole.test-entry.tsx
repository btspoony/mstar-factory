import { Storage, Text, View, mount, signal } from "nsh";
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
import { ForemanConsole } from "./ForemanConsole";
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
import type { FactorySceneIR, SceneEventIR, SceneRefusalNoticeIR } from "./scene-ir-contract";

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
        state: "working", takingOver: false, createdMs: P2_CONSOLE_NOW - 125_000, updatedMs: P2_CONSOLE_NOW,
        branch: "feat/home-visual", engineProfile: "OMP", modelName: "default-high", hasMStarView: true,
      },
      {
        id: "p2-color", address: "local/hc-pm-2", machineId: "local", factoryId: "factory-1", parentId: "p2-orche",
        kind: "managed_subagent", role: "pm", title: "移动端配色核对", statusSummary: "两套配色方案已出，等你挑一套",
        state: "waiting_decision", takingOver: false, createdMs: P2_CONSOLE_NOW - 238_500, updatedMs: P2_CONSOLE_NOW,
        branch: "feat/color", engineProfile: "Codex", modelName: "claude-sonnet-4", hasMStarView: false,
      },
      {
        id: "p2-dark", address: "local/hc-drt-3", machineId: "local", factoryId: "factory-1", parentId: "p2-orche",
        kind: "managed_subagent", role: "drt", title: "深色配色一致性检查", statusSummary: "正在核对深色主题对比度",
        state: "working", takingOver: false, createdMs: P2_CONSOLE_NOW - 195_000, updatedMs: P2_CONSOLE_NOW,
        branch: "feat/dark-colors", engineProfile: "OMP", hasMStarView: false,
      },
      {
        id: "p2-review", address: "local/hc-mgr-4", machineId: "local", factoryId: "factory-1", parentId: "p2-orche",
        kind: "managed_subagent", role: "mgr", title: "跨引擎复核报告", statusSummary: "安全与边界复核已完成",
        state: "done", takingOver: false, createdMs: P2_CONSOLE_NOW - 495_000, updatedMs: P2_CONSOLE_NOW,
        branch: "feat/review", engineProfile: "OMP", hasMStarView: false,
      },
      {
        id: "p2-mini-visual", address: "local-mini/hc-pm-5", machineId: "local-mini", factoryId: "factory-2",
        kind: "managed_subagent", role: "pm", title: "远程预览联调", statusSummary: "正在验证局域网预览与回退",
        state: "working", takingOver: false, createdMs: P2_CONSOLE_NOW - 150_000, updatedMs: P2_CONSOLE_NOW,
        branch: "feat/preview", engineProfile: "OMP", hasMStarView: false,
      },
      {
        id: "p2-mini-bench", address: "local-mini/hc-drt-6", machineId: "local-mini", factoryId: "factory-2",
        kind: "managed_subagent", role: "drt", title: "预览基准耗时核对", statusSummary: "正在核对预览打开耗时",
        state: "working", takingOver: false, createdMs: P2_CONSOLE_NOW - 95_000, updatedMs: P2_CONSOLE_NOW,
        branch: "feat/bench", engineProfile: "OMP", hasMStarView: false,
      },
      {
        id: "p2-taking", address: "gcp-vps/hc-take-7", machineId: "gcp-vps",
        kind: "external_hc", role: "external", title: "夜间巡检报告复核", statusSummary: "你已接管现场",
        state: "taking_over", takingOver: true, createdMs: null, updatedMs: null, engineProfile: "OMP", hasMStarView: false,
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
        scope: "factory", factoryId: "factory-1", label: "mstar-factory · Mindcore 0.2.0", rev: 12,
        rememberedCount: 8, pendingCount: 2, notes: ["喜欢简洁排版"], liveConnected: true,
        candidates: [
          { id: "mc-full-1", scope: "factory", factoryId: "factory-1", summary: "偏好留白多一点", kind: "preference", principal: "owner", source: "capture", status: "pending" },
        ],
      },
      {
        scope: "factory", factoryId: "factory-2", label: "预览项目 · Mindcore 0.2.0", rev: 7,
        rememberedCount: 5, pendingCount: 1, notes: ["先给结论和效果"], liveConnected: true,
        candidates: [
          { id: "mc-full-2", scope: "factory", factoryId: "factory-2", summary: "预览链接优先给局域网直连", kind: "preference", principal: "owner", source: "capture", status: "pending" },
        ],
      },
      {
        scope: "hub", label: "跨项目共享偏好 · Mindcore 0.2.0", rev: 4,
        rememberedCount: 16, pendingCount: 0, notes: ["只展示真实已耗时"], candidates: [], liveConnected: true,
      },
    ],
    summary: {
      activeFactories: 2, runningActors: 4, externalActors: 1, pendingDecisions: 1,
      takingOverActors: 1, blockedActors: 0, filteredNoiseCount: 6,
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

function createFakeHub(options?: {
  readonly withSceneEvents?: boolean;
  readonly withPrefixExternalSnapshot?: boolean;
  readonly withDecisionSceneSnapshot?: boolean;
  readonly withMindSnapshot?: boolean;
  readonly withFullP2Console?: boolean;
  readonly withTakeoverSnapshot?: boolean;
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

  const sceneListeners = new Set<(event: SceneEventIR) => void>();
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
    episodes: null,
    reasoner: null,
    activeWork: () => working.size,
    whenReady: async () => {},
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
      pushChief("human", text);
      chiefLastHuman = text;
      if (text.includes("告警")) {
        const global = text.includes("全局");
        const technical = text.includes("英文技术");
        const at = new Date().toISOString();
        const alarm: ForemanAlarm = {
          alarmId: `alarm-${++alarmCounter}`,
          factoryId: global ? null : (factories[0]?.id ?? "hub"),
          reason: technical
            ? "wake reclaim unproven: worktree running Foreman"
            : global
              ? "重启恢复未完成，需要确认状态"
              : "模型请求超时，需要确认已恢复",
          createdAt: at,
          acknowledgedAt: null,
        };
        alarms = [alarm, ...alarms];
        bus.emit({ type: "foreman.alarm", alarm });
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
        const global = text.includes("全局");
        const technical = text.includes("英文技术");
        const at = new Date().toISOString();
        const alarm: ForemanAlarm = {
          alarmId: `alarm-${++alarmCounter}`,
          factoryId: global ? null : factoryId,
          reason: technical
            ? "wake reclaim unproven: worktree running Foreman"
            : global
              ? "重启恢复未完成，需要确认状态"
              : "模型请求超时，需要确认已恢复",
          createdAt: at,
          acknowledgedAt: null,
        };
        alarms = [alarm, ...alarms];
        bus.emit({ type: "foreman.alarm", alarm });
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
    ...(options?.withTakeoverSnapshot === true
      ? {
          getSceneSnapshot: async (): Promise<FactorySceneIR> => {
            takeoverSnapshotCalls.set(takeoverSnapshotCalls() + 1);
            if (takeoverSnapshotFail()) throw new Error("simulated scene snapshot failure");
            const factoryIdValue = factories[0]?.id ?? ("factory-1" as FactoryId);
            const effectiveTakingOver = takeoverSnapshotStale() ? true : snapshotTakingOver;
            return {
              schemaVersion: 1,
              generatedAtMs: Date.now(),
              machines: [
                {
                  id: "local",
                  ownerLabel: "本机电脑",
                  rawName: "local",
                  kind: "local",
                  status: "connected",
                },
              ],
              factories: factories.map((factory) => ({
                id: factory.id,
                name: factory.name,
                activeActorCount: 1,
                pendingDecisionCount: 0,
                takingOverCount: effectiveTakingOver ? 1 : 0,
              })),
              actors: [
                {
                  id: `${factoryIdValue}:wk-1`,
                  address: "wk-1",
                  machineId: "local",
                  factoryId: factoryIdValue,
                  kind: "managed_orche",
                  role: "orche",
                  title: "看板主线",
                  statusSummary: "执行联调任务中",
                  state: effectiveTakingOver ? "taking_over" : "working",
                  takingOver: effectiveTakingOver,
                  createdMs: Date.now() - 125_000,
                  updatedMs: Date.now(),
                  hasMStarView: true,
                },
              ],
              decisions: [],
              memories: [],
              summary: {
                activeFactories: factories.length,
                runningActors: effectiveTakingOver ? 0 : 1,
                externalActors: 0,
                pendingDecisions: 0,
                takingOverActors: effectiveTakingOver ? 1 : 0,
                blockedActors: 0,
                filteredNoiseCount: 0,
              },
            };
          },
        }
      : {}),
    ...(options?.withPrefixExternalSnapshot === true
      ? {
          getSceneSnapshot: async (): Promise<FactorySceneIR> => ({
            schemaVersion: 1,
            generatedAtMs: Date.now(),
            machines: [{ id: "local", ownerLabel: "本机电脑", rawName: "local", kind: "local", status: "connected" }],
            factories: [],
            actors: [prefixExternalActor],
            decisions: [],
            memories: [],
            summary: {
              activeFactories: 0,
              runningActors: 1,
              externalActors: 1,
              pendingDecisions: 0,
              takingOverActors: 0,
              blockedActors: 0,
              filteredNoiseCount: 0,
            },
          }),
        }
      : {}),
    ...(options?.withMindSnapshot === true
      ? {
          getSceneSnapshot: async (): Promise<FactorySceneIR> => ({
            schemaVersion: 1,
            generatedAtMs: Date.now(),
            machines: [
              {
                id: "local",
                ownerLabel: "本机电脑",
                rawName: "local",
                kind: "local",
                status: "connected",
              },
            ],
            factories: factories.map((factory) => ({
              id: factory.id,
              name: factory.name,
              activeActorCount: 0,
              pendingDecisionCount: 0,
              takingOverCount: 0,
            })),
            actors: [],
            decisions: [],
            memories: [
              {
                scope: "hub",
                label: "mind:hub",
                rev: hubMindState.records.length + hubMindState.candidates.length,
                rememberedCount: hubMindState.records.length,
                pendingCount: hubMindState.candidates.filter(
                  (candidate) => candidate.status === "pending",
                ).length,
                notes: hubMindState.records.slice(0, 5).map((record) => record.slice(0, 200)),
                candidates: hubMindState.candidates.map((candidate) => ({
                  id: candidate.id,
                  scope: "hub",
                  summary: candidate.text,
                  kind: candidate.kind,
                  principal: candidate.principal,
                  source: candidate.source,
                  status: candidate.status,
                })),
                liveConnected: true,
              },
            ],
            summary: {
              activeFactories: factories.length,
              runningActors: 0,
              externalActors: 0,
              pendingDecisions: 0,
              takingOverActors: 0,
              blockedActors: 0,
              filteredNoiseCount: 0,
            },
          }),
        }
      : {}),
    ...(options?.withDecisionSceneSnapshot === true
      ? {
          getSceneSnapshot: async (): Promise<FactorySceneIR> => ({
            schemaVersion: 1,
            generatedAtMs: Date.now(),
            machines: [],
            factories: [],
            actors: [],
            decisions: [
              {
                id: "dec-snapshot-1",
                title: "快照拍板事项",
                summary: "来自真实场景快照",
                options: [{ id: "approve", label: "同意" }],
                createdMs: Date.now(),
                bundleId: "bundle-abc",
                prRef: "#42",
              },
            ],
            memories: [],
            summary: {
              activeFactories: 0,
              runningActors: 0,
              externalActors: 0,
              pendingDecisions: 1,
              takingOverActors: 0,
              blockedActors: 0,
              filteredNoiseCount: 0,
            },
          }),
        }
      : {}),
    ...(options?.withFullP2Console === true
      ? {
          getSceneSnapshot: async (): Promise<FactorySceneIR> => buildFullP2ConsoleSceneIR(),
        }
      : {}),
    ...(options?.withSceneEvents === true ||
    options?.withDecisionSceneSnapshot === true ||
    options?.withTakeoverSnapshot === true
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
    id: "mind:factory-1",
    factoryId: "factory-1",
    label: "Mindcore · factory:factory-1",
    rev: 2,
    cognitionCount: 1,
    cognitionNotes: ["已锁定 Layout 3a 与 64×64 桌宠上限"],
    candidates: [
      {
        id: "cand-1",
        principal: "worker:wk-1",
        source: "hc:wk-1",
        kind: "decision",
        text: "保留窄屏单主区折叠横幅",
        status: "pending",
      },
    ],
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
    notInstalled: [],
    untrusted: [],
    probeFailed: [],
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
const baseTestPorts = createDefaultV3Ports({
  hub: null,
  initialTemplates: createDefaultWorkTemplateSnapshot(),
  initialMinds,
});

const buildTestPorts = (withOpenUrl: boolean): V3UiPorts => {
  const hubPortsByHub = new WeakMap<SingleProcessHub, V3UiPorts>();
  const hubAwareMindcore = (): V3UiPorts["mindcore"] => {
    const hub = liveHub();
    if (hub === null) return baseTestPorts.mindcore;
    let hubPorts = hubPortsByHub.get(hub);
    if (hubPorts === undefined) {
      hubPorts = createDefaultV3Ports({
        hub,
        initialTemplates: createDefaultWorkTemplateSnapshot(),
        initialMinds,
      });
      hubPortsByHub.set(hub, hubPorts);
    }
    return hubPorts.mindcore;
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
      recordDecision: (request) => baseTestPorts.mstarView.recordDecision(request),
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
const settingsOpen = signal(false);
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

function mountConsole(fullCapture: boolean) {
  if (fullCapture) {
    liveHub.set(createFakeHub({ withFullP2Console: true }));
    engineAlert.set(null);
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
        hub={liveHub()}
        ports={omitOpenUrl() ? portsWithoutOpenUrl : portsWithOpenUrl}
        assistantName={assistantName()}
        onRenameAssistant={(next) => assistantName.set(next)}
        engineName={consoleEngineName()}
        modelSummary={describeModelPreference(modelSelection(), consoleEngineName())}
        settingsOpen={settingsOpen}
        onToggleSettings={() => settingsOpen.set(!settingsOpen())}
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
      />
      <Text
        testID="exit-port-log"
        style={{ position: "absolute", left: 0, bottom: 22, width: 220, opacity: 0, pointerEvents: "none" }}
        class="text-(length:--text-label) text-ink-faint"
      >
        {`${exitLog().join(" ")} ${takeoverHubLog().map((item) => `同步态:${item}`).join(" ")} 终端数:${hcListCalls()} 订阅:${sceneSubCount()}/${sceneUnsubCount()} 快照:${takeoverSnapshotCalls()}`}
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
        testID="probe-steer-log"
        style={{ position: "absolute", left: 480, bottom: 0, opacity: 0, pointerEvents: "none" }}
        class="text-(length:--text-label) text-ink-faint"
      >
        {`${refusalSteerLog().length}|${refusalSteerLog().join(",")}`}
      </Text>
      {fullCapture ? null : (
      <View class="absolute bottom-0 left-0 flex-row items-center gap-0.5 bg-surface-raised">
        <Button testID="harness-herdr-ok" onPress={() => herdrShouldSucceed.set(!herdrShouldSucceed())} class="h-4 w-4 items-center justify-center">
          <Text class="text-(length:--text-label) text-ink">接</Text>
        </Button>
        <Button
          testID="harness-takeover-refuse"
          onPress={() => takeoverRefuse.set(!takeoverRefuse())} class="h-4 w-4 items-center justify-center">
          <Text class="text-(length:--text-label) text-ink">拒</Text>
        </Button>
        <Button testID="harness-takeover-reject" onPress={() => takeoverReject.set(!takeoverReject())} class="h-4 w-4 items-center justify-center">
          <Text class="text-(length:--text-label) text-ink">抛</Text>
        </Button>
        <Button
          testID="harness-prefix-external"
          onPress={() => {
            const next = createFakeHub({ withPrefixExternalSnapshot: true });
            void next.createFactory("前缀冲突工厂").then(() => liveHub.set(next));
          }}
          class="h-4 w-4 items-center justify-center"
        >
          <Text class="text-(length:--text-label) text-ink">缀</Text>
        </Button>
        <Button
          testID="harness-external-terminals"
          onPress={() => {
            externalTerminalEnabled.set(true);
            const next = createFakeHub();
            void next.createFactory("外部观察工厂").then(() => liveHub.set(next));
          }}
          class="h-4 w-4 items-center justify-center"
        >
          <Text class="text-(length:--text-label) text-ink">外</Text>
        </Button>
        <Button testID="harness-openurl-fail" onPress={() => openUrlShouldFail.set(true)} class="h-4 w-4 items-center justify-center">
          <Text class="text-(length:--text-label) text-ink">败</Text>
        </Button>
        <Button testID="harness-openurl-ok" onPress={() => openUrlShouldFail.set(false)} class="h-4 w-4 items-center justify-center">
          <Text class="text-(length:--text-label) text-ink">成</Text>
        </Button>
        <Button testID="harness-no-openurl" onPress={() => omitOpenUrl.set(!omitOpenUrl())} class="h-4 w-4 items-center justify-center">
          <Text class="text-(length:--text-label) text-ink">缺</Text>
        </Button>
        <Button testID="harness-mstar-fail" onPress={() => mstarShouldFail.set(!mstarShouldFail())} class="h-4 w-4 items-center justify-center">
          <Text class="text-(length:--text-label) text-ink">桥</Text>
        </Button>
        <Button
          testID="harness-hub-null"
          onPress={() => {
            if (liveHub() !== null) {
              savedHub = liveHub();
              liveHub.set(null);
            }
          }}
          class="h-4 w-4 items-center justify-center"
        >
          <Text class="text-(length:--text-label) text-ink">断</Text>
        </Button>
        <Button
          testID="harness-hub-restore"
          onPress={() => {
            if (savedHub !== null) {
              liveHub.set(savedHub);
              savedHub = null;
            }
          }}
          class="h-4 w-4 items-center justify-center"
        >
          <Text class="text-(length:--text-label) text-ink">续</Text>
        </Button>
        <Button
          testID="harness-scene-hub"
          onPress={() => {
            const next = createFakeHub({ withSceneEvents: true });
            void next.createFactory("场景工厂").then(() => liveHub.set(next));
          }}
          class="h-4 w-4 items-center justify-center"
        >
          <Text class="text-(length:--text-label) text-ink">景</Text>
        </Button>
        <Button
          testID="harness-takeover-snapshot-stale"
          onPress={() => takeoverSnapshotStale.set(!takeoverSnapshotStale())}
          class="h-4 w-4 items-center justify-center"
        >
          <Text class="text-(length:--text-label) text-ink">旧</Text>
        </Button>
        <Button
          testID="harness-takeover-snapshot-fail"
          onPress={() => takeoverSnapshotFail.set(!takeoverSnapshotFail())}
          class="h-4 w-4 items-center justify-center"
        >
          <Text class="text-(length:--text-label) text-ink">败</Text>
        </Button>
        <Button
          testID="harness-takeover-snapshot"
          onPress={() => {
            const next = createFakeHub({ withTakeoverSnapshot: true });
            void next.createFactory("接管快照工厂").then(() => liveHub.set(next));
          }}
          class="h-4 w-4 items-center justify-center"
        >
          <Text class="text-(length:--text-label) text-ink">接</Text>
        </Button>
        <Button
          testID="harness-mind-hub"
          onPress={() => {
            const next = createFakeHub({ withMindSnapshot: true });
            void next.createFactory("心智工厂").then(() => liveHub.set(next));
          }}
          class="h-4 w-4 items-center justify-center"
        >
          <Text class="text-(length:--text-label) text-ink">心</Text>
        </Button>
        <Button
          testID="harness-scene-decision-hub"
          onPress={() => {
            const next = createFakeHub({ withDecisionSceneSnapshot: true });
            void next.createFactory("快照决策工厂").then(() => liveHub.set(next));
          }}
          class="h-4 w-4 items-center justify-center"
        >
          <Text class="text-(length:--text-label) text-ink">决</Text>
        </Button>
        <Button
          testID="harness-emit-collab"
          onPress={() => {
            (liveHub() as unknown as { emitTestSceneEvent?: (event: SceneEventIR) => void } | null)?.emitTestSceneEvent?.({
              id: `se-collab-${Date.now()}`,
              kind: "actors_collaborating",
              occurredAtMs: Date.now(),
            });
          }}
          class="h-4 w-4 items-center justify-center"
        >
          <Text class="text-(length:--text-label) text-ink">协</Text>
        </Button>
        <Button
          testID="harness-emit-deliverable"
          onPress={() => {
            (liveHub() as unknown as { emitTestSceneEvent?: (event: SceneEventIR) => void } | null)?.emitTestSceneEvent?.({
              id: `se-deliver-${Date.now()}`,
              kind: "deliverable_ready",
              occurredAtMs: Date.now(),
            });
          }}
          class="h-4 w-4 items-center justify-center"
        >
          <Text class="text-(length:--text-label) text-ink">喜</Text>
        </Button>
        <Button testID="harness-alert-missing" onPress={() => engineAlert.set("引擎不可用 reason=missing")} class="h-4 w-4 items-center justify-center">
          <Text class="text-(length:--text-label) text-ink">失</Text>
        </Button>
        <Button testID="harness-alert-untrusted" onPress={() => engineAlert.set("引擎不可用 reason=untrusted")} class="h-4 w-4 items-center justify-center">
          <Text class="text-(length:--text-label) text-ink">信</Text>
        </Button>
        <Button
          testID="harness-inject-refusal"
          onPress={() =>
            latestRefusal.set({
              code: "RATE_LIMITED",
              retryable: true,
              message: "上游服务限流，可稍后重试",
            })
          }
          class="h-4 w-4 items-center justify-center"
        >
          <Text class="text-(length:--text-label) text-ink">限</Text>
        </Button>
        <Button
          testID="harness-inject-refusal-dispatched"
          onPress={() =>
            latestRefusal.set({
              code: "RATE_LIMITED",
              retryable: true,
              promptDispatched: true,
              message: "上游限流但提示已派发",
            })
          }
          class="h-4 w-4 items-center justify-center"
        >
          <Text class="text-(length:--text-label) text-ink">派</Text>
        </Button>
        <Button
          testID="harness-inject-refusal-nonretryable-rl"
          onPress={() =>
            latestRefusal.set({
              code: "RATE_LIMITED",
              retryable: false,
              message: "上游限流暂不可自动重试",
            })
          }
          class="h-4 w-4 items-center justify-center"
        >
          <Text class="text-(length:--text-label) text-ink">停</Text>
        </Button>
        <Button testID="harness-console-fail" onPress={() => consoleSendFail.set(!consoleSendFail())} class="h-4 w-4 items-center justify-center">
          <Text class="text-(length:--text-label) text-ink">败</Text>
        </Button>
        <Button testID="harness-steer-chief" onPress={() => refusalSteerMode.set("chief")} class="h-4 w-4 items-center justify-center">
          <Text class="text-(length:--text-label) text-ink">主</Text>
        </Button>
        <Button testID="harness-steer-actor" onPress={() => refusalSteerMode.set("actor")} class="h-4 w-4 items-center justify-center">
          <Text class="text-(length:--text-label) text-ink">员</Text>
        </Button>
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

Storage.getItem("mstar.p2.fullConsoleCapture")
  .then((value) => mountConsole(value === "1"))
  .catch(() => mountConsole(false));
