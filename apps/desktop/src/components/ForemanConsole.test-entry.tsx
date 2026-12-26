import { View, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { createBus } from "../../../../packages/hub/src/bus.ts";
import type { ForemanAlarm } from "../../../../packages/hub/src/foreman-alarms.ts";
import type { ConversationSnapshot } from "../../../../packages/hub/src/foreman-conversation.ts";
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
import { createDefaultV3Ports, type MindcoreNodeSnapshot } from "../console-state-ports";
import { DEFAULT_ASSISTANT_NAME, createDefaultWorkTemplateSnapshot } from "../console-state-v3";

function createFakeHub(): SingleProcessHub {
  const bus = createBus();
  const factories: Factory[] = [];
  const conversations = new Map<string, ConversationSnapshot["entries"][number][]>();
  let alarms: ForemanAlarm[] = [];
  const working = new Set<string>();
  let factoryCounter = 0;
  let alarmCounter = 0;
  let turnCounter = 0;
  let entrySeq = 0;
  const mountedRepos: AttachedRepo[] = [];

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

  return {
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
        const at = new Date().toISOString();
        const alarm: ForemanAlarm = {
          alarmId: `alarm-${++alarmCounter}`,
          factoryId: global ? null : factoryId,
          reason: global ? "重启恢复未完成，需要确认状态" : "模型请求超时，需要确认已恢复",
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
    attachRepo: async (path) => {
      const repo: AttachedRepo = {
        repoHandle: "repo_console",
        displayName: path.split("/").pop() || "repo",
        defaultBranch: "main",
        headCommit: "cafebabe1234",
        ignoresMstar: true,
      };
      if (!mountedRepos.some((item) => item.repoHandle === repo.repoHandle)) mountedRepos.push(repo);
      return { ok: true, value: repo };
    },
    verifyRepo: async (handle) => {
      const repo = mountedRepos.find((item) => item.repoHandle === handle);
      return repo ? { ok: true, value: repo } : { ok: false, code: "REPO_NOT_ATTACHED" };
    },
    detachRepo: async (handle) => {
      const index = mountedRepos.findIndex((item) => item.repoHandle === handle);
      if (index >= 0) mountedRepos.splice(index, 1);
      return { ok: true, value: { detached: true } };
    },
    listMountedRepos: () => [...mountedRepos],
    listWorkers: async (request) => ({
      ok: true,
      value: {
        workers:
          request.factoryId === factories[0]?.id
            ? [
                {
                  address: "wk-1",
                  name: "console-worker",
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

mount(() => (
  <Window
    id="console"
    title="ForemanConsole test"
    defaultSize={{ width: 1360, height: 860 }}
    minSize={{ width: 720, height: 560 }}
  >
    <View class="relative h-full w-full">
      <ForemanConsole
        hub={liveHub()}
        ports={createDefaultV3Ports({
          hub: liveHub(),
          initialTemplates: createDefaultWorkTemplateSnapshot(),
          initialMinds,
        })}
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
