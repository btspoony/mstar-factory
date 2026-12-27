import { Text, View, mount, signal } from "nsh";
import { Button } from "nsh/base";
import { Window } from "nsh/desktop";
import { createBus } from "../../../../packages/hub/src/bus.ts";
import type { ConversationEntry } from "../../../../packages/hub/src/foreman-conversation.ts";
import type { MindcoreAdoptPreview, MindcoreNodeSnapshot } from "../console-state-ports";
import type { CanvasNodeItem, L2DecisionCardItem } from "../console-state-v3";
import type { SingleProcessHub } from "../single-process-hub";
import type { LoginState } from "../login";
import type { UpdaterState } from "../updater";
import { ForemanConsole } from "./ForemanConsole";
import { NodeInspectorDrawer } from "./NodeInspectorDrawer";
import type { SceneActorIR, SceneRefusalNoticeIR } from "./scene-ir-contract";

const SAMPLE_NODE: CanvasNodeItem = {
  id: "mstar-factory:t3a1",
  factoryId: "mstar-factory",
  parentId: "mind:mstar-factory",
  kind: "orche",
  roleLabel: "研发主管",
  title: "inbox 原子写入",
  addr: "hc://local/mstar-factory/t3a1",
  harness: "OMP (oh-my-pi)",
  model: "reasoning-pro",
  worktree: "feat/inbox-atomic",
  status: "running",
  statusText: "运行中",
  elapsed: "12:34",
  hetero: false,
  brief:
    "已完成 inbox 原子写入接口草案，研发席位正在补齐幂等重放单测。\n安全审查同步核对 Windows 覆盖语义，当前无阻塞。",
  l2CardId: "card-ci",
  hasMStarView: true,
  mstarViewLabel: "CI 审查工作台",
  files: [
    "packages/hub/src/inbox-store.ts",
    "packages/hub/src/inbox-store.test.ts",
  ],
  snippet:
    "[t3a1] outbox: write tmp -> rename inbox-004.json (atomic)\n[t3a1] mindcore-mcp: capture cand-1 accepted",
  diff: " M packages/hub/src/inbox-store.ts\n?? packages/hub/src/inbox-store.test.ts",
};

const BLOCKED_NODE: CanvasNodeItem = {
  ...SAMPLE_NODE,
  id: "demo-web:t5d8",
  factoryId: "demo-web",
  roleLabel: "前端",
  title: "字体资产权限",
  addr: "hc://local/demo-web/t5d8",
  status: "blocked",
  statusText: "阻塞",
  elapsed: "04:10",
  brief: "尝试读取仓库外 ~/Assets/fonts/ 被安全边界挂起，等待权限裁定。",
};

const INITIAL_MIND: MindcoreNodeSnapshot = {
  id: "mind:mstar-factory",
  factoryId: "mstar-factory",
  label: "Mindcore · factory:mstar-factory",
  rev: 4,
  cognitionCount: 2,
  cognitionNotes: [
    "判断 #1：hub_inbox 采用 tmp + rename 原子写入保证幂等。",
    "判断 #2：knowledge_write 仅允许 Hub 串行提交。",
  ],
  candidates: [
    {
      id: "cand-1",
      principal: "orche/t3a1",
      source: "mindcore-mcp",
      kind: "fact",
      text: "Windows 下 rename 覆盖目标前需确认无读句柄锁定。",
      status: "pending",
    },
    {
      id: "cand-2",
      principal: "review/t3b2",
      source: "mindcore-cli",
      kind: "decision",
      text: "CI 缓存键包含 lockfile 哈希与操作系统标识。",
      status: "pending",
    },
    {
      id: "cand-3",
      principal: "orche/t2a9",
      source: "mindcore-mcp",
      kind: "note",
      text: "已完成的历史记录样例。",
      status: "promoted",
    },
  ],
  liveConnected: false,
};

const INITIAL_L2_CARD: L2DecisionCardItem = {
  id: "card-ci",
  factoryId: "mstar-factory",
  nodeId: "mstar-factory:t3a1",
  shortLabel: "CI 缓存交付已就绪",
  tone: "attention",
  badge: "L2 待拍板 · 交付确认",
  title: "合并 CI 缓存键隔离补丁",
  action: "合并到主干分支",
  target: "mstar-factory",
  scope: "仅更新 .github/workflows/ci.yml",
  risk: "首次冷启动会重建缓存",
  reversible: "可一键 revert 该 commit",
  options: [
    { id: "merge", label: "批准合并", detail: "立即记录并推进交付" },
    { id: "hold", label: "暂缓观察", detail: "保持现场等待人工复核" },
  ],
  selectedOptionId: null,
  resolvedOptionId: null,
  resolvedAt: null,
};

const open = signal(true);
const mode = signal<"brief" | "mind">("brief");
const activeNode = signal<CanvasNodeItem | null>(SAMPLE_NODE);
const mind = signal<MindcoreNodeSnapshot>(INITIAL_MIND);
const l2Card = signal<L2DecisionCardItem | null>(INITIAL_L2_CARD);
const actionNotice = signal<string | null>(null);
const lastEvent = signal("none");
const detailMode = signal(false);
const takingOver = signal(false);
const adoptPreview = signal<MindcoreAdoptPreview | null>(null);
const steerShouldFail = signal(false);
const refusal = signal<SceneRefusalNoticeIR | null>(null);
const refusalShouldFail = signal(false);
const refusalWithHandler = signal(true);
const refusalRetryAvailable = signal(true);
const clearedRefusalCount = signal(0);
const consoleHarnessOpen = signal(false);
const consoleSendShouldFail = signal(false);
const consoleSendLog = signal<readonly string[]>([]);
const consoleSettingsOpen = signal(false);
const consoleLogin = signal<LoginState>("off");
const consoleUpdater = signal<UpdaterState>({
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

const SAMPLE_ACTOR: SceneActorIR = {
  id: SAMPLE_NODE.id,
  address: SAMPLE_NODE.addr,
  machineId: "local",
  factoryId: SAMPLE_NODE.factoryId,
  kind: "managed_orche",
  role: "orche",
  title: SAMPLE_NODE.title,
  statusSummary: SAMPLE_NODE.statusText,
  state: "working",
  takingOver: false,
  createdMs: Date.now() - 754_000,
  updatedMs: Date.now(),
  branch: "feat/inbox-atomic",
  hasMStarView: true,
  currentStep: "正在补齐幂等重放单测",
  resumeToken: "rt-inbox-42",
  usage: {
    inputTokens: 12000,
    outputTokens: 3400,
    cacheReadTokens: 48000,
    cacheWriteTokens: 1200,
    reasoningTokens: 800,
    costUsd: 0.42,
    contextWindowUsed: 64000,
    contextWindowSize: 200000,
  },
  recentToolCalls: [
    {
      id: "tc-1",
      name: "Edit",
      status: "completed",
      exitCode: 0,
      diff: "@@ -1 +1 @@\n- const old = 0;\n+ const next = 1;",
    },
    {
      id: "tc-2",
      name: "Bash",
      status: "running",
      diff: "+ nsh test inbox",
    },
  ],
};

const activeActor = signal<SceneActorIR>(SAMPLE_ACTOR);

const getLatestRefusal = () => refusal();
const clearLatestRefusal = () => {
  clearedRefusalCount.set(clearedRefusalCount() + 1);
  refusal.set(null);
};

const fakeHub = {
  steerActor: async (_actorId: string, _prompt: string) =>
    steerShouldFail()
      ? { ok: false as const, code: "TIMEOUT" as const }
      : { ok: true as const, value: { sent: true } },
  getLatestRefusal,
  clearLatestRefusal,
} as unknown as SingleProcessHub;

const consoleBus = createBus();
const consoleChiefEntries: ConversationEntry[] = [];
let consoleTurnSeq = 0;
const sendConsoleChief = async (text: string) => {
  consoleSendLog.set([...consoleSendLog(), text]);
  if (consoleSendShouldFail()) return { status: "busy" as const };
  consoleTurnSeq += 1;
  consoleChiefEntries.push({
    sequence: consoleTurnSeq,
    occurredAt: new Date(Date.now() + consoleTurnSeq).toISOString(),
    role: "human",
    text,
  });
  return { status: "admitted" as const, turnId: `console-chief-${consoleTurnSeq}`, humanSequence: consoleTurnSeq };
};
const consoleHub = {
  bus: consoleBus,
  store: null,
  episodes: null,
  reasoner: null,
  activeWork: () => 0,
  whenReady: async () => {},
  turnActive: () => false,
  drain: async () => {},
  resume: async () => {},
  dispose: async () => {},
  listFactories: () => [],
  createFactory: async () => null,
  prepareFactory: async () => {},
  readConversation: async () => null,
  sendMessage: async (_factoryId: string, text: string) => sendConsoleChief(text),
  sendChiefMessage: sendConsoleChief,
  listChiefMessages: () => [...consoleChiefEntries],
  readChiefConversation: async () => ({
    factoryName: "小星",
    entries: [...consoleChiefEntries],
    turn: { inFlight: false, humanSequence: null },
  }),
  cancelTurn: async () => {},
  cancelChiefTurn: async () => {},
  listAlarms: () => [],
  acknowledgeAlarm: () => false,
  listModels: async () => ({
    ok: true as const,
    value: {
      providers: [],
      defaultProvider: null,
      defaultModel: null,
      customizable: false,
      source: "fixture",
    },
  }),
  advertisedModels: async () => ({ ok: true as const, value: [] }),
  currentModel: async () => ({ ok: true as const, value: null }),
  listWorkers: async () => ({ ok: true as const, value: { workers: [] } }),
  getLatestRefusal,
  clearLatestRefusal,
} as unknown as SingleProcessHub;

mount(() => (
  <Window
    id="node-inspector-test"
    title="NodeInspectorDrawer test"
    defaultSize={{ width: 520, height: 820 }}
    minSize={{ width: 420, height: 600 }}
  >
    <View class="h-full w-full flex-col bg-surface">
      <View class="flex-row flex-wrap items-center gap-1.5 border-b border-edge bg-surface-raised px-2 py-1.5">
        <Button
          testID="harness-toggle-open"
          onPress={() => open.set(!open())}
          class="rounded-(--radius-sm) border border-edge bg-surface px-2 py-0.5"
        >
          <Text class="text-(length:--text-label) text-ink">
            {open() ? "close" : "open"}
          </Text>
        </Button>
        <Button
          testID="harness-switch-blocked"
          onPress={() => {
            activeNode.set(BLOCKED_NODE);
            l2Card.set(null);
            mode.set("brief");
          }}
          class="rounded-(--radius-sm) border border-edge bg-surface px-2 py-0.5"
        >
          <Text class="text-(length:--text-label) text-ink">blocked</Text>
        </Button>
        <Button
          testID="harness-mind-only"
          onPress={() => {
            activeNode.set(null);
            mode.set("mind");
          }}
          class="rounded-(--radius-sm) border border-edge bg-surface px-2 py-0.5"
        >
          <Text class="text-(length:--text-label) text-ink">mind-only</Text>
        </Button>
        <Button
          testID="harness-toggle-detail"
          onPress={() => detailMode.set(!detailMode())}
          class="rounded-(--radius-sm) border border-edge bg-surface px-2 py-0.5"
        >
          <Text class="text-(length:--text-label) text-ink">detail</Text>
        </Button>
        <Button
          testID="harness-toggle-takeover"
          onPress={() => takingOver.set(!takingOver())}
          class="rounded-(--radius-sm) border border-edge bg-surface px-2 py-0.5"
        >
          <Text class="text-(length:--text-label) text-ink">takeover</Text>
        </Button>
        <Button
          testID="harness-toggle-mstar"
          onPress={() => {
            const current = activeNode();
            if (current !== null) activeNode.set({ ...current, hasMStarView: !current.hasMStarView });
          }}
          class="rounded-(--radius-sm) border border-edge bg-surface px-2 py-0.5"
        >
          <Text class="text-(length:--text-label) text-ink">preview</Text>
        </Button>
        <Button
          testID="harness-toggle-steer-fail"
          onPress={() => steerShouldFail.set(!steerShouldFail())}
          class="rounded-(--radius-sm) border border-edge bg-surface px-2 py-0.5"
        >
          <Text class="text-(length:--text-label) text-ink">steer-fail</Text>
        </Button>
        <Button
          testID="harness-inject-refusal"
          onPress={() =>
            refusal.set({
              code: "RATE_LIMITED",
              retryable: true,
              message: "上游服务限流，可稍后重试",
            })
          }
          class="rounded-(--radius-sm) border border-edge bg-surface px-2 py-0.5"
        >
          <Text class="text-(length:--text-label) text-ink">refusal</Text>
        </Button>
        <Button
          testID="harness-inject-refusal-quota"
          onPress={() =>
            refusal.set({
              code: "QUOTA_EXCEEDED",
              retryable: true,
              message: "上游额度已用完",
            })
          }
          class="rounded-(--radius-sm) border border-edge bg-surface px-2 py-0.5"
        >
          <Text class="text-(length:--text-label) text-ink">quota</Text>
        </Button>
        <Button
          testID="harness-inject-refusal-model"
          onPress={() =>
            refusal.set({
              code: "MODEL_NOT_FOUND",
              retryable: false,
              message: "所选模型不存在或已下线",
            })
          }
          class="rounded-(--radius-sm) border border-edge bg-surface px-2 py-0.5"
        >
          <Text class="text-(length:--text-label) text-ink">model</Text>
        </Button>
        <Button
          testID="harness-inject-refusal-overflow"
          onPress={() =>
            refusal.set({
              code: "CONTEXT_OVERFLOW",
              retryable: true,
              message: "上下文长度超出模型窗口",
            })
          }
          class="rounded-(--radius-sm) border border-edge bg-surface px-2 py-0.5"
        >
          <Text class="text-(length:--text-label) text-ink">overflow</Text>
        </Button>
        <Button
          testID="harness-inject-refusal-other"
          onPress={() =>
            refusal.set({
              code: "UPSTREAM_UNAVAILABLE",
              retryable: true,
              message: "上游连接异常",
            })
          }
          class="rounded-(--radius-sm) border border-edge bg-surface px-2 py-0.5"
        >
          <Text class="text-(length:--text-label) text-ink">other-refusal</Text>
        </Button>
        <Button
          testID="harness-toggle-refusal-fail"
          onPress={() => refusalShouldFail.set(!refusalShouldFail())}
          class="rounded-(--radius-sm) border border-edge bg-surface px-2 py-0.5"
        >
          <Text class="text-(length:--text-label) text-ink">refusal-fail</Text>
        </Button>
        <Button
          testID="harness-toggle-refusal-handler"
          onPress={() => refusalWithHandler.set(!refusalWithHandler())}
          class="rounded-(--radius-sm) border border-edge bg-surface px-2 py-0.5"
        >
          <Text class="text-(length:--text-label) text-ink">refusal-handler</Text>
        </Button>
        <Button
          testID="harness-toggle-refusal-availability"
          onPress={() => refusalRetryAvailable.set(!refusalRetryAvailable())}
          class="rounded-(--radius-sm) border border-edge bg-surface px-2 py-0.5"
        >
          <Text class="text-(length:--text-label) text-ink">refusal-avail</Text>
        </Button>
        <Button
          testID="harness-inject-refusal-nonretryable-rl"
          onPress={() =>
            refusal.set({
              code: "RATE_LIMITED",
              retryable: false,
              message: "上游限流暂不可自动重试",
            })
          }
          class="rounded-(--radius-sm) border border-edge bg-surface px-2 py-0.5"
        >
          <Text class="text-(length:--text-label) text-ink">rl-blocked</Text>
        </Button>
        <Button
          testID="harness-mount-console"
          onPress={() => consoleHarnessOpen.set(!consoleHarnessOpen())}
          class="rounded-(--radius-sm) border border-edge bg-surface px-2 py-0.5"
        >
          <Text class="text-(length:--text-label) text-ink">console</Text>
        </Button>
        <Button
          testID="harness-console-fail"
          onPress={() => consoleSendShouldFail.set(!consoleSendShouldFail())}
          class="rounded-(--radius-sm) border border-edge bg-surface px-2 py-0.5"
        >
          <Text class="text-(length:--text-label) text-ink">console-fail</Text>
        </Button>
        <Text testID="probe-console-send-log" class="text-(length:--text-label) text-ink-faint">
          {`${consoleSendLog().length}|${consoleSendLog().join(",")}`}
        </Text>
        <Text testID="probe-refusal-state" class="text-(length:--text-label) text-ink-faint">
          {`cleared:${clearedRefusalCount()} live:${refusal() === null ? 0 : 1}`}
        </Text>
        <Button
          testID="harness-null-usage"
          onPress={() =>
            activeActor.set({
              ...SAMPLE_ACTOR,
              resumeToken: undefined,
              usage: {
                inputTokens: null,
                outputTokens: null,
                cacheReadTokens: null,
                cacheWriteTokens: null,
                reasoningTokens: null,
                costUsd: null,
                contextWindowUsed: null,
                contextWindowSize: null,
              },
            })
          }
          class="rounded-(--radius-sm) border border-edge bg-surface px-2 py-0.5"
        >
          <Text class="text-(length:--text-label) text-ink">null-usage</Text>
        </Button>
        <Text testID="probe-event" class="text-(length:--text-label) text-ink-faint">
          {`event:${lastEvent()}`}
        </Text>
      </View>

      {consoleHarnessOpen() ? (
        <View testID="console-harness-root" class="min-h-0 flex-1">
          <ForemanConsole
            hub={consoleHub}
            engineName="OMP"
            modelSummary="默认模型"
            settingsOpen={consoleSettingsOpen}
            onToggleSettings={() => consoleSettingsOpen.set(!consoleSettingsOpen())}
            catalogTier="catalog"
            modelSelection={null}
            onSelectModel={() => {}}
            login={consoleLogin}
            onToggleLogin={() => {}}
            updater={{
              updater: consoleUpdater,
              onCheckUpdate: () => {},
              onDownloadUpdate: () => {},
              onRestartToUpdate: () => {},
              onSettleUpdate: () => {},
              onWithdrawUpdate: () => {},
            }}
            onChangeEngine={() => {}}
          />
        </View>
      ) : (
      <View class="min-h-0 flex-1 items-end">
        <NodeInspectorDrawer
          open={open()}
          mode={mode()}
          node={activeNode()}
          mind={mind()}
          l2Card={l2Card()}
          actionNotice={actionNotice()}
          detailMode={detailMode()}
          takingOver={takingOver()}
          hub={fakeHub}
          actor={activeActor()}
          refusalRetryAvailable={refusalRetryAvailable()}
          onRetryRefusal={
            refusalWithHandler()
              ? async () => {
                  lastEvent.set("refusal-retry");
                  return !refusalShouldFail();
                }
              : undefined
          }
          adoptPreview={adoptPreview()}
          adoptSourceFactoryIds={["factory-source-b"]}
          onAdoptPreview={(sourceId) => {
            adoptPreview.set({
              sourceMindId: `mind:${sourceId}`,
              records: [
                { id: "rec-1", kind: "record", text: "提交前先跑类型检查" },
                { id: "ent-2", kind: "entry", text: "发布前核对变更日志" },
              ],
            });
            lastEvent.set(`adopt-preview:${sourceId}`);
          }}
          onAdopt={(item) => {
            lastEvent.set(
              item.recordId !== undefined
                ? `adopt-record:${item.recordId}`
                : `adopt-entry:${item.entryId ?? "none"}`,
            );
          }}
          onHandBack={(node) => {
            actionNotice.set("已交还给团队继续处理");
            lastEvent.set(`handback:${node.id}`);
          }}
          onChangeMode={(next) => {
            mode.set(next);
            lastEvent.set(`mode:${next}`);
          }}
          onClose={() => {
            open.set(false);
            lastEvent.set("closed");
          }}
          onOpenMStarView={(node) => {
            actionNotice.set(`MStar View 桥接尚未接入：${node.id}`);
            lastEvent.set(`mstar-view:${node.id}`);
          }}
          onTakeoverHerdr={(node) => {
            actionNotice.set(`Herdr 接管桥接尚未接入：${node.addr}`);
            lastEvent.set(`herdr:${node.addr}`);
          }}
          onSelectL2Option={(cardId, optionId) => {
            const current = l2Card();
            if (current && current.id === cardId) {
              l2Card.set({ ...current, selectedOptionId: optionId });
            }
            lastEvent.set(`l2-select:${cardId}:${optionId}`);
          }}
          onConfirmL2={(cardId) => {
            const current = l2Card();
            if (current && current.id === cardId && current.selectedOptionId !== null) {
              l2Card.set({
                ...current,
                resolvedOptionId: current.selectedOptionId,
                resolvedAt: "14:25",
              });
            }
            lastEvent.set(`l2-confirm:${cardId}`);
          }}
          onReviewCandidate={(factoryId, candidateId, action) => {
            const current = mind();
            const nextStatus = action === "promote" ? "promoted" : "dropped";
            mind.set({
              ...current,
              rev: action === "promote" ? current.rev + 1 : current.rev,
              candidates: current.candidates.map((cand) =>
                cand.id === candidateId ? { ...cand, status: nextStatus } : cand,
              ),
            });
            actionNotice.set(`已执行 ${action}：${candidateId}`);
            lastEvent.set(`review:${factoryId}:${candidateId}:${action}`);
          }}
          onAbsorbAll={(factoryId) => {
            const current = mind();
            const pending = current.candidates.filter((cand) => cand.status === "pending").length;
            mind.set({
              ...current,
              rev: current.rev + pending,
              candidates: current.candidates.map((cand) =>
                cand.status === "pending" ? { ...cand, status: "promoted" } : cand,
              ),
            });
            actionNotice.set(`已串行归并 ${pending} 条候选`);
            lastEvent.set(`absorb:${factoryId}`);
          }}
        />
      </View>
      )}
    </View>
  </Window>
));
