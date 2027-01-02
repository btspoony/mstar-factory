import { Text, View, mount, signal } from "nsh";
import { Button, Input } from "nsh/base";
import { Window } from "nsh/desktop";
import type { MindcoreAdoptPreview, MindcoreNodeSnapshot } from "../console-state-ports";
import type { CanvasNodeItem, L2DecisionCardItem } from "../console-state-v3";
import type { SingleProcessHub } from "../single-process-hub";
import { NodeInspectorDrawer, type NodeInspectorDrawerTab } from "./NodeInspectorDrawer";
import type {
  SceneActorIR,
  SceneExchangePairIR,
  SceneExchangeRecordIR,
  SceneRefusalNoticeIR,
} from "./scene-ir-contract";

const SAMPLE_NODE: CanvasNodeItem = {
  id: "mstar-factory:t3a1", factoryId: "mstar-factory", parentId: "mind:mstar-factory", kind: "orche",
  roleLabel: "研发主管", title: "inbox 原子写入", addr: "hc://local/mstar-factory/t3a1",
  harness: "OMP (oh-my-pi)", model: "reasoning-pro", worktree: "feat/inbox-atomic",
  status: "running", statusText: "运行中", elapsed: "12:34", hetero: false,
  brief: "已完成 inbox 原子写入接口草案，研发席位正在补齐幂等重放单测。\n安全审查同步核对 Windows 覆盖语义，当前无阻塞。",
  l2CardId: "card-ci", hasMStarView: true, mstarViewLabel: "CI 审查工作台",
  files: ["packages/hub/src/inbox-store.ts", "packages/hub/src/inbox-store.test.ts"],
  snippet: "[t3a1] outbox: write tmp -> rename inbox-004.json (atomic)\n[t3a1] mindcore-mcp: capture cand-1 accepted",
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
  id: "mind:mstar-factory", factoryId: "mstar-factory", label: "Mindcore · factory:mstar-factory",
  rev: 4, cognitionCount: 2,
  cognitionNotes: [
    "判断 #1：hub_inbox 采用 tmp + rename 原子写入保证幂等。",
    "判断 #2：knowledge_write 仅允许 Hub 串行提交。",
  ],
  candidates: [
    { id: "cand-1", principal: "orche/t3a1", source: "mindcore-mcp", kind: "fact", text: "Windows 下 rename 覆盖目标前需确认无读句柄锁定。", status: "pending" },
    { id: "cand-2", principal: "review/t3b2", source: "mindcore-cli", kind: "decision", text: "CI 缓存键包含 lockfile 哈希与操作系统标识。", status: "pending" },
    { id: "cand-3", principal: "orche/t2a9", source: "mindcore-mcp", kind: "note", text: "已完成的历史记录样例。", status: "promoted" },
  ],
  liveConnected: false,
};

const INITIAL_L2_CARD: L2DecisionCardItem = {
  id: "card-ci", factoryId: "mstar-factory", nodeId: "mstar-factory:t3a1",
  shortLabel: "CI 缓存交付已就绪", tone: "attention", badge: "L2 待拍板 · 交付确认",
  title: "合并 CI 缓存键隔离补丁", action: "合并到主干分支", target: "mstar-factory",
  scope: "仅更新 .github/workflows/ci.yml", risk: "首次冷启动会重建缓存",
  reversible: "可一键 revert 该 commit",
  options: [
    { id: "merge", label: "批准合并", detail: "立即记录并推进交付" },
    { id: "hold", label: "暂缓观察", detail: "保持现场等待人工复核" },
  ],
  selectedOptionId: null, resolvedOptionId: null, resolvedAt: null,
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

const SAMPLE_ACTOR: SceneActorIR = {
  id: SAMPLE_NODE.id, address: SAMPLE_NODE.addr, machineId: "local", factoryId: SAMPLE_NODE.factoryId,
  kind: "managed_orche", role: "orche", title: SAMPLE_NODE.title, statusSummary: SAMPLE_NODE.statusText,
  state: "working", takingOver: false, createdMs: Date.now() - 754_000, updatedMs: Date.now(),
  branch: "feat/inbox-atomic", hasMStarView: true, currentStep: "正在补齐幂等重放单测", resumeToken: "rt-inbox-42",
  alias: "factory-lead", duty: "统筹 inbox 原子写入与协作", adoptionMode: "managed", hcLabelSynced: true,
  usage: { inputTokens: 12000, outputTokens: 3400, cacheReadTokens: 48000, cacheWriteTokens: 1200, reasoningTokens: 800, costUsd: 0.42, contextWindowUsed: 64000, contextWindowSize: 200000 },
  recentToolCalls: [
    { id: "tc-1", name: "Edit", status: "completed", exitCode: 0, diff: "@@ -1 +1 @@\n- const old = 0;\n+ const next = 1;" },
    { id: "tc-2", name: "Bash", status: "running", diff: "+ nsh test inbox" },
  ],
};

const activeActor = signal<SceneActorIR>(SAMPLE_ACTOR);
const actorEmptyAddress = signal(false);
const steerTarget = signal("");

const getLatestRefusal = () => refusal();
const clearLatestRefusal = () => {
  clearedRefusalCount.set(clearedRefusalCount() + 1);
  refusal.set(null);
};

const EXCHANGE_BASE_MS = Date.UTC(2026, 11, 28, 8, 0, 0);

const EXCHANGES: readonly SceneExchangeRecordIR[] = [
  {
    id: "ex-4", fromActorId: "cloud-1", toActorId: SAMPLE_ACTOR.id, fromAlias: "cloud-lead", toAlias: "factory-lead",
    protocol: "hc_envelope", kind: "sync", summary: "同步云端构建进度",
    body: "sync: 首帧 183 KiB，余量充足。", occurredAtMs: EXCHANGE_BASE_MS + 2000,
  },
  {
    id: "ex-1", fromActorId: SAMPLE_ACTOR.id, toActorId: "mini-1", fromAlias: "factory-lead", toAlias: "mini-lead",
    protocol: "chief_route", kind: "task", summary: "派发冒烟构建任务",
    body: "task: 执行 build-farm 冒烟构建并回传结果。", occurredAtMs: EXCHANGE_BASE_MS + 5000,
  },
  {
    id: "ex-5", fromActorId: SAMPLE_ACTOR.id, toActorId: "mini-1", fromAlias: "factory-lead", toAlias: "mini-lead",
    protocol: "outbox", kind: "memo", summary: "备忘发版窗口",
    body: "memo: 周五前完成灰度。", occurredAtMs: EXCHANGE_BASE_MS + 1000,
  },
  {
    id: "ex-3", fromActorId: SAMPLE_ACTOR.id, toActorId: "mini-1", fromAlias: "factory-lead", toAlias: "mini-lead",
    protocol: "steer", kind: "question", summary: "请确认缓存键格式",
    body: "是否沿用 lockfile 哈希？", occurredAtMs: EXCHANGE_BASE_MS + 3000,
  },
  {
    id: "ex-2", fromActorId: "mini-1", toActorId: SAMPLE_ACTOR.id, fromAlias: "mini-lead", toAlias: "factory-lead",
    protocol: "hc_envelope", kind: "verdict", summary: "核验结论：快照体积达标",
    body: '<hc from="mini-lead">verdict: PASS 快照余量充足</hc>', occurredAtMs: EXCHANGE_BASE_MS + 4000,
  },
  {
    id: "ex-other", fromActorId: "mini-1", toActorId: "cloud-1", fromAlias: "mini-lead", toAlias: "cloud-lead",
    protocol: "hc_envelope", kind: "report", summary: "第三方无关汇报",
    body: "report: 其他两台机器的汇报", occurredAtMs: EXCHANGE_BASE_MS + 6000,
  },
];

const PAIR_FIXTURE: SceneExchangePairIR = {
  pairKey: "mstar-factory:t3a1|mini-1",
  actorAId: SAMPLE_ACTOR.id,
  actorBId: "mini-1",
  count: 3,
  bidirectional: true,
  latestDirection: "a_to_b",
  latestAtMs: EXCHANGE_BASE_MS + 5000,
  latestKind: "task",
  latestSummary: "派发冒烟构建任务",
  crossSpace: true,
};

const makeRootActor = (id: string, address: string, alias: string): SceneActorIR => ({
  id,
  address,
  machineId: "local",
  kind: "managed_orche",
  role: "orche",
  title: alias,
  statusSummary: "工作中",
  state: "working",
  takingOver: false,
  createdMs: EXCHANGE_BASE_MS,
  updatedMs: EXCHANGE_BASE_MS,
  hasMStarView: false,
  alias,
  adoptionMode: "managed",
});

const makeNodeForId = (id: string): CanvasNodeItem => {
  const actor = ACTORS_FIXTURE.find((item) => item.id === id) ?? SAMPLE_ACTOR;
  return { ...SAMPLE_NODE, id: actor.id, addr: actor.address, title: actor.title };
};

const ACTORS_FIXTURE: readonly SceneActorIR[] = [
  SAMPLE_ACTOR,
  makeRootActor("mini-1", "mini/hc-mini-1", "mini-lead"),
  makeRootActor("cloud-1", "cloud/hc-cloud-1", "cloud-lead"),
  makeRootActor("remote-1", "remote/hc-r1", "remote-ops"),
  makeRootActor("old-a", "old/hc-a", "old-alpha"),
  makeRootActor("old-b", "old/hc-b", "old-beta"),
  makeRootActor("a-peer", "local/a-peer", "peer-a"),
  makeRootActor("b-owner", "local/b-owner", "owner-b"),
  makeRootActor("a-owner", "local/a-owner", "owner-a"),
  makeRootActor("z-peer", "local/z-peer", "peer-z"),
  { ...makeRootActor("b-child", "local/b-child", "child-b"), parentId: "b-owner", kind: "managed_subagent", role: "pm" },
];

const OLD_PAIR: SceneExchangePairIR = {
  pairKey: "old-a|old-b",
  actorAId: "old-a",
  actorBId: "old-b",
  count: 4,
  bidirectional: false,
  latestDirection: "a_to_b",
  latestAtMs: EXCHANGE_BASE_MS - 10_000,
  latestKind: "task",
  latestSummary: "旧区间派发任务 3",
  crossSpace: true,
};

const OLD_PAIR_RECORDS: readonly SceneExchangeRecordIR[] = [1, 2, 3, 4].map((index) => ({
  id: `old-ex-${index}`,
  fromActorId: "old-a",
  toActorId: "old-b",
  fromAlias: "old-alpha",
  toAlias: "old-beta",
  protocol: "chief_route",
  kind: "task",
  summary: `旧区间派发任务 ${index}`,
  body: `<hc from="old-alpha">task: 旧区间第 ${index} 条</hc>`,
  occurredAtMs: EXCHANGE_BASE_MS - 20_000 + index * 1000,
}));

const UNRELATED_RECENT_SLICE: readonly SceneExchangeRecordIR[] = Array.from({ length: 50 }, (_, i) => ({
  id: `recent-noise-${i}`,
  fromActorId: "mini-1",
  toActorId: "cloud-1",
  fromAlias: "mini-lead",
  toAlias: "cloud-lead",
  protocol: "hc_envelope",
  kind: "sync",
  summary: `近期无关往来 ${i}`,
  body: "sync: noise",
  occurredAtMs: EXCHANGE_BASE_MS + 100_000 + i * 1000,
}));

const HUB_ALL_EXCHANGES: readonly SceneExchangeRecordIR[] = [...EXCHANGES, ...OLD_PAIR_RECORDS];

const EMPTY_ONEWAY_PAIR: SceneExchangePairIR = {
  ...PAIR_FIXTURE,
  pairKey: `${SAMPLE_ACTOR.id}|remote-1`,
  actorAId: SAMPLE_ACTOR.id,
  actorBId: "remote-1",
  count: 0,
  bidirectional: false,
  latestDirection: "b_to_a",
};

const EMPTY_BIDI_PAIR: SceneExchangePairIR = {
  ...EMPTY_ONEWAY_PAIR,
  bidirectional: true,
};

const SUB_PAIR_A_FIRST: SceneExchangePairIR = {
  pairKey: "a-peer|b-owner",
  actorAId: "a-peer",
  actorBId: "b-owner",
  count: 1,
  bidirectional: true,
  latestDirection: "a_to_b",
  latestAtMs: EXCHANGE_BASE_MS + 5000,
  latestKind: "task",
  latestSummary: "子画布外部端口往来",
  crossSpace: true,
};

const SUB_PAIR_PEER_Z: SceneExchangePairIR = {
  ...SUB_PAIR_A_FIRST,
  pairKey: "a-owner|z-peer",
  actorAId: "z-peer",
  actorBId: "a-owner",
};

const SUB_CHILD_PAIR: SceneExchangePairIR = {
  ...SUB_PAIR_A_FIRST,
  pairKey: "b-child|b-owner",
  actorAId: "b-child",
  actorBId: "b-owner",
};

const SUB_PAIR_RECORDS: readonly SceneExchangeRecordIR[] = [
  {
    id: "sub-ex-1",
    fromActorId: "a-peer",
    toActorId: "b-owner",
    fromAlias: "peer-a",
    toAlias: "owner-b",
    protocol: "chief_route",
    kind: "task",
    summary: "外部端口任务同步",
    body: "<hc from=\"peer-a\">task: 外部端口任务同步</hc>",
    occurredAtMs: EXCHANGE_BASE_MS + 7000,
  },
];

const activeTab = signal<NodeInspectorDrawerTab | undefined>(undefined);
const activePair = signal<SceneExchangePairIR | null>(null);
const contextActorId = signal<string | null>(null);
const previewOverride = signal<readonly SceneExchangeRecordIR[] | null>(null);
const listFilterProbe = signal("none");
const tabEvent = signal("none");
const composerDraft = signal("");
const hcSyncEnabled = signal(true);
const useIdentityCallbacks = signal(true);
const usePropsExchanges = signal(true);
const controlledHcMode = signal(false);
const controlledHcValue = signal(true);
const noAliasMode = signal(false);
const assistantName = signal("小星");
const identityFail = signal(false);
const adoptFail = signal(false);

const fakeHub = {
  steerActor: async (actorId: string, _prompt: string) => {
    steerTarget.set(actorId);
    if (actorId !== SAMPLE_NODE.addr) return { ok: false as const, code: "WORKER_NOT_FOUND" as const };
    return steerShouldFail()
      ? { ok: false as const, code: "TIMEOUT" as const }
      : { ok: true as const, value: { sent: true } };
  },
  listActorExchanges: async (filter?: { readonly actorId?: string; readonly limit?: number }) => {
    listFilterProbe.set(`actor=${filter?.actorId ?? "all"};limit=${String(filter?.limit ?? 0)}`);
    const source =
      filter?.actorId !== undefined
        ? HUB_ALL_EXCHANGES.concat(SUB_PAIR_RECORDS).filter(
            (row) => row.fromActorId === filter.actorId || row.toActorId === filter.actorId,
          )
        : HUB_ALL_EXCHANGES.concat(SUB_PAIR_RECORDS);
    return source.slice(0, filter?.limit ?? 500);
  },
  upsertActorIdentity: async (input: { readonly alias?: string; readonly duty?: string }) => {
    if (identityFail()) {
      lastEvent.set("identity-fail");
      return { ok: false as const, code: "IO_FAILED" as const };
    }
    activeActor.set({
      ...activeActor(),
      ...(input.alias !== undefined ? { alias: input.alias } : {}),
      ...(input.duty !== undefined ? { duty: input.duty } : {}),
    });
    lastEvent.set(`hub-upsert:${input.alias ?? ""}`);
    return { ok: true as const, value: {} };
  },
  adoptExternalActor: async (input: { readonly alias?: string }) => {
    if (adoptFail()) {
      lastEvent.set("adopt-fail");
      return { ok: false as const, code: "WORKER_NOT_FOUND" as const };
    }
    activeActor.set({ ...activeActor(), adoptionMode: "adopted_external" });
    lastEvent.set(`hub-adopt:${input.alias ?? ""}`);
    return { ok: true as const, value: {} };
  },
  getHcLabelSyncEnabled: () => hcSyncEnabled(),
  setHcLabelSyncEnabled: async (enabled: boolean) => {
    hcSyncEnabled.set(enabled);
    return enabled;
  },
  getLatestRefusal,
  clearLatestRefusal,
} as unknown as SingleProcessHub;

const PROBE_BUTTON = "rounded-(--radius-sm) border border-edge bg-surface px-2 py-0.5";
const PROBE_TEXT = "text-(length:--text-label) text-ink";

const TOP_BUTTONS: readonly {
  readonly testID: string;
  readonly label: () => string;
  readonly onPress: () => void;
}[] = [
  { testID: "harness-toggle-open", label: () => (open() ? "close" : "open"), onPress: () => open.set(!open()) },
  {
    testID: "harness-switch-blocked",
    label: () => "blocked",
    onPress: () => { activeNode.set(BLOCKED_NODE); l2Card.set(null); mode.set("brief"); },
  },
  {
    testID: "harness-mind-only",
    label: () => "mind-only",
    onPress: () => { activeNode.set(null); mode.set("mind"); },
  },
  { testID: "harness-toggle-detail", label: () => "detail", onPress: () => detailMode.set(!detailMode()) },
  { testID: "harness-toggle-takeover", label: () => "takeover", onPress: () => takingOver.set(!takingOver()) },
  {
    testID: "harness-toggle-mstar",
    label: () => "preview",
    onPress: () => {
      const current = activeNode();
      if (current !== null) activeNode.set({ ...current, hasMStarView: !current.hasMStarView });
    },
  },
  { testID: "harness-toggle-steer-fail", label: () => "steer-fail", onPress: () => steerShouldFail.set(!steerShouldFail()) },
  { testID: "harness-actor-empty-address", label: () => "empty-addr", onPress: () => actorEmptyAddress.set(!actorEmptyAddress()) },
  {
    testID: "harness-open-node-collab",
    label: () => "node-collab",
    onPress: () => {
      activePair.set(null); activeTab.set("collab"); mode.set("brief");
      contextActorId.set(null); previewOverride.set(null);
      activeNode.set(SAMPLE_NODE); activeActor.set(SAMPLE_ACTOR);
    },
  },
  {
    testID: "harness-open-pair-collab",
    label: () => "pair-collab",
    onPress: () => {
      activePair.set(PAIR_FIXTURE); activeTab.set("collab"); mode.set("brief");
      contextActorId.set(null); previewOverride.set(null);
      activeNode.set(SAMPLE_NODE); activeActor.set(SAMPLE_ACTOR);
    },
  },
  {
    testID: "harness-open-old-pair",
    label: () => "old-pair",
    onPress: () => {
      activePair.set(OLD_PAIR); activeTab.set("collab"); mode.set("brief");
      contextActorId.set(null);
      previewOverride.set(UNRELATED_RECENT_SLICE);
      activeNode.set(makeNodeForId("old-a")); activeActor.set(ACTORS_FIXTURE.find((a) => a.id === "old-a")!);
    },
  },
  {
    testID: "harness-open-empty-oneway",
    label: () => "empty-oneway",
    onPress: () => {
      activePair.set(EMPTY_ONEWAY_PAIR); activeTab.set("collab"); mode.set("brief");
      contextActorId.set(null); previewOverride.set([]);
      activeNode.set(SAMPLE_NODE); activeActor.set(SAMPLE_ACTOR);
    },
  },
  {
    testID: "harness-open-empty-bidi",
    label: () => "empty-bidi",
    onPress: () => {
      activePair.set(EMPTY_BIDI_PAIR); activeTab.set("collab"); mode.set("brief");
      contextActorId.set(null); previewOverride.set([]);
      activeNode.set(SAMPLE_NODE); activeActor.set(SAMPLE_ACTOR);
    },
  },
  {
    testID: "harness-sub-peer-a",
    label: () => "sub-peer-a",
    onPress: () => {
      activePair.set(SUB_PAIR_A_FIRST); activeTab.set("collab"); mode.set("brief");
      previewOverride.set([]); contextActorId.set("b-owner");
      const owner = ACTORS_FIXTURE.find((a) => a.id === "b-owner")!;
      activeActor.set(owner); activeNode.set(makeNodeForId("b-owner"));
    },
  },
  {
    testID: "harness-sub-peer-z",
    label: () => "sub-peer-z",
    onPress: () => {
      activePair.set(SUB_PAIR_PEER_Z); activeTab.set("collab"); mode.set("brief");
      previewOverride.set([]); contextActorId.set("a-owner");
      const owner = ACTORS_FIXTURE.find((a) => a.id === "a-owner")!;
      activeActor.set(owner); activeNode.set(makeNodeForId("a-owner"));
    },
  },
  {
    testID: "harness-sub-child",
    label: () => "sub-child",
    onPress: () => {
      activePair.set(SUB_CHILD_PAIR); activeTab.set("collab"); mode.set("brief");
      previewOverride.set([]); contextActorId.set("b-owner");
      const owner = ACTORS_FIXTURE.find((a) => a.id === "b-owner")!;
      activeActor.set(owner); activeNode.set(makeNodeForId("b-owner"));
    },
  },
  {
    testID: "harness-actor-readonly",
    label: () => "readonly-ext",
    onPress: () => {
      activeNode.set(SAMPLE_NODE);
      activeActor.set({ ...SAMPLE_ACTOR, adoptionMode: "readonly_external", alias: "ext-runner" });
      activeTab.set("brief");
      mode.set("brief");
    },
  },
  {
    testID: "harness-actor-state-takeover",
    label: () => "state-takeover",
    onPress: () => {
      activeActor.set({ ...SAMPLE_ACTOR, takingOver: false, state: "taking_over" });
      activeTab.set("brief");
      mode.set("brief");
    },
  },
  { testID: "harness-toggle-identity-cb", label: () => "id-cb", onPress: () => useIdentityCallbacks.set(!useIdentityCallbacks()) },
  { testID: "harness-toggle-prop-ex", label: () => "prop-ex", onPress: () => usePropsExchanges.set(!usePropsExchanges()) },
  { testID: "harness-toggle-identity-fail", label: () => "id-fail", onPress: () => identityFail.set(!identityFail()) },
  { testID: "harness-toggle-adopt-fail", label: () => "adopt-fail", onPress: () => adoptFail.set(!adoptFail()) },
  { testID: "harness-assistant-xingzai", label: () => "星仔", onPress: () => assistantName.set("星仔") },
];

const REFUSAL_BUTTONS: readonly {
  readonly testID: string;
  readonly label: string;
  readonly notice: SceneRefusalNoticeIR;
}[] = [
  { testID: "harness-inject-refusal", label: "refusal", notice: { code: "RATE_LIMITED", retryable: true, message: "上游服务限流，可稍后重试" } },
  { testID: "harness-inject-refusal-quota", label: "quota", notice: { code: "QUOTA_EXCEEDED", retryable: true, message: "上游额度已用完" } },
  { testID: "harness-inject-refusal-model", label: "model", notice: { code: "MODEL_NOT_FOUND", retryable: false, message: "所选模型不存在或已下线" } },
  { testID: "harness-inject-refusal-overflow", label: "overflow", notice: { code: "CONTEXT_OVERFLOW", retryable: true, message: "上下文长度超出模型窗口" } },
  { testID: "harness-inject-refusal-other", label: "other-refusal", notice: { code: "PROVIDER_FAILED", retryable: true, message: "上游连接异常" } },
];

const TOGGLE_BUTTONS: readonly {
  readonly testID: string;
  readonly label: string;
  readonly onPress: () => void;
}[] = [
  { testID: "harness-toggle-refusal-fail", label: "refusal-fail", onPress: () => refusalShouldFail.set(!refusalShouldFail()) },
  { testID: "harness-toggle-refusal-handler", label: "refusal-handler", onPress: () => refusalWithHandler.set(!refusalWithHandler()) },
  { testID: "harness-toggle-refusal-availability", label: "refusal-avail", onPress: () => refusalRetryAvailable.set(!refusalRetryAvailable()) },
  {
    testID: "harness-controlled-hc",
    label: "controlled-hc",
    onPress: () => {
      controlledHcValue.set(hcSyncEnabled());
      controlledHcMode.set(!controlledHcMode());
    },
  },
  {
    testID: "harness-external-hc",
    label: "external-hc",
    onPress: () => {
      const next = !controlledHcValue();
      controlledHcValue.set(next);
      hcSyncEnabled.set(next);
    },
  },
  {
    testID: "harness-actor-no-alias",
    label: "no-alias",
    onPress: () => noAliasMode.set(!noAliasMode()),
  },
];

mount(() => (
  <Window
    id="node-inspector-test"
    title="NodeInspectorDrawer test"
    defaultSize={{ width: 520, height: 820 }}
    minSize={{ width: 420, height: 600 }}
  >
    <View class="h-full w-full flex-col bg-surface">
      <View class="flex-row flex-wrap items-center gap-1.5 border-b border-edge bg-surface-raised px-2 py-1.5">
        {TOP_BUTTONS.map((item) => (
          <Button testID={item.testID} onPress={item.onPress} class={PROBE_BUTTON}>
            <Text class={PROBE_TEXT}>{item.label()}</Text>
          </Button>
        ))}
        {REFUSAL_BUTTONS.map((item) => (
          <Button testID={item.testID} onPress={() => refusal.set({ ...item.notice })} class={PROBE_BUTTON}>
            <Text class={PROBE_TEXT}>{item.label}</Text>
          </Button>
        ))}
        {TOGGLE_BUTTONS.map((item) => (
          <Button testID={item.testID} onPress={item.onPress} class={PROBE_BUTTON}>
            <Text class={PROBE_TEXT}>{item.label}</Text>
          </Button>
        ))}
        <Text testID="probe-refusal-state" class="text-(length:--text-label) text-ink-faint">
          {`cleared:${clearedRefusalCount()} live:${refusal() === null ? 0 : 1}`}
        </Text>
        <Text testID="probe-steer-target" class="text-(length:--text-label) text-ink-faint">
          {steerTarget()}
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
          class={PROBE_BUTTON}
        >
          <Text class={PROBE_TEXT}>null-usage</Text>
        </Button>
        <Text testID="probe-event" class="text-(length:--text-label) text-ink-faint">
          {`event:${lastEvent()}`}
        </Text>
        <Text testID="probe-list-filter" class="text-(length:--text-label) text-ink-faint">
          {listFilterProbe()}
        </Text>
        <Text testID="probe-tab-event" class="text-(length:--text-label) text-ink-faint">
          {`tab:${tabEvent()}`}
        </Text>
        <Input testID="probe-composer" value={composerDraft()} readonly class="w-32" />
      </View>

      <View class="min-h-0 flex-1 items-end">
        <NodeInspectorDrawer
          open={open()}
          mode={mode()}
          assistantName={assistantName()}
          activeTab={activeTab()}
          pair={activePair()}
          exchanges={previewOverride() ?? (usePropsExchanges() ? EXCHANGES : undefined)}
          actors={ACTORS_FIXTURE}
          contextActorId={contextActorId()}
          hcLabelSyncEnabled={controlledHcMode() ? controlledHcValue() : undefined}
          onChangeHcLabelSync={
            controlledHcMode()
              ? (enabled: boolean) => {
                  controlledHcValue.set(enabled);
                  lastEvent.set(`hc-change:${String(enabled)}`);
                }
              : undefined
          }
          node={activeNode()}
          mind={mind()}
          l2Card={l2Card()}
          actionNotice={actionNotice()}
          detailMode={detailMode()}
          takingOver={takingOver()}
          hub={fakeHub}
          actor={
            actorEmptyAddress()
              ? { ...activeActor(), address: "" }
              : noAliasMode()
                ? { ...activeActor(), alias: undefined, title: "p2-orche 移动端配色" }
                : activeActor()
          }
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
          onChangeTab={(tab) => {
            activeTab.set(tab);
            tabEvent.set(tab);
          }}
          onMentionActor={(alias) => {
            composerDraft.set(`@${alias} `);
            lastEvent.set(`mention:${alias}`);
          }}
          onUpdateActorIdentity={
            useIdentityCallbacks()
              ? (input) => {
                  activeActor.set({ ...activeActor(), alias: input.alias, duty: input.duty });
                  lastEvent.set(`identity:${input.alias}:${input.duty}`);
                }
              : undefined
          }
          onAdoptExternalActor={
            useIdentityCallbacks()
              ? (input) => {
                  activeActor.set({
                    ...activeActor(),
                    adoptionMode: "adopted_external",
                    ...(input.alias !== undefined ? { alias: input.alias } : {}),
                  });
                  lastEvent.set(`adopt:${input.actorId}:${input.alias ?? ""}`);
                }
              : undefined
          }
          onOpenActorSubCanvas={(actorId) => {
            lastEvent.set(`subcanvas:${actorId}`);
          }}
          onOpenSettings={() => {
            lastEvent.set("open-settings");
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
    </View>
  </Window>
));
