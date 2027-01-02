import { Storage, Text, View, mount, signal } from "nsh";
import type { JSX } from "nsh";
import { Button } from "nsh/base";
import { Window } from "nsh/desktop";
import type { FactorySceneIR, SceneEventIR } from "./scene-ir-contract";
import {
  registerSceneRenderer,
  SceneRendererSurface,
  sceneRendererById,
  type SceneRenderActions,
  type SceneRenderer,
  type SceneRendererId,
  type SceneRendererProps,
} from "./SceneRenderer";

const NOW = 1_735_193_000_000;

const SAMPLE_IR: FactorySceneIR = {
  schemaVersion: 1,
  generatedAtMs: NOW,
  machines: [
    { id: "local", ownerLabel: "本机电脑", rawName: "local", kind: "local", status: "connected", endpointHint: "127.0.0.1:50981" },
    { id: "local-mini", ownerLabel: "工作室 Mini", rawName: "local-mini", kind: "lan", status: "connected", endpointHint: "100.108.6.56" },
    { id: "gcp-vps", ownerLabel: "云端主机", rawName: "gcp-vps", kind: "tailscale", status: "connected", endpointHint: "mstar.tailnet.ts.net" },
  ],
  factories: [
    { id: "f-1", name: "一号项目", repoDisplayName: "mstar-factory", activeActorCount: 4, pendingDecisionCount: 1, takingOverCount: 0 },
    { id: "f-2", name: "二号项目", repoDisplayName: "mstar-factory-docs", activeActorCount: 1, pendingDecisionCount: 0, takingOverCount: 0 },
  ],
  actors: [
    {
      id: "a-orche", address: "local/hc-orche-1", machineId: "local", factoryId: "f-1",
      kind: "managed_orche", role: "orche", title: "首页视觉方向打磨", statusSummary: "正在统筹首页视觉方向",
      alias: "factory", duty: "总控与协作编排", adoptionMode: "managed",
      state: "working", takingOver: false, createdMs: NOW - 125_000, updatedMs: NOW,
      branch: "feat/home-visual", engineProfile: "OMP", modelName: "default-high",
      previewUrl: "http://127.0.0.1:4173/orche", hasMStarView: true, bundleId: "bundle-778", prRef: "PR-42",
    },
    {
      id: "a-worker", address: "local/hc-pm-2", machineId: "local", factoryId: "f-1", parentId: "a-orche",
      kind: "managed_subagent", role: "pm", title: "移动端配色核对", statusSummary: "有两套配色等你挑一套",
      alias: "pm-color",
      state: "waiting_decision", takingOver: false, createdMs: NOW - 65_000, updatedMs: NOW,
      branch: "feat/color", engineProfile: "Codex", modelName: "claude-sonnet-4", hasMStarView: false,
    },
    {
      id: "a-taking", address: "gcp-vps/hc-take-3", machineId: "gcp-vps",
      kind: "external_hc", role: "external", title: "夜间巡检报告复核", statusSummary: "你已接管现场",
      alias: "vps-relay", duty: "跨机中继值守", adoptionMode: "adopted_external",
      state: "taking_over", takingOver: true, createdMs: null, updatedMs: null, engineProfile: "OMP", hasMStarView: false,
    },
    {
      id: "a-blocked", address: "local/hc-mgr-4", machineId: "local", factoryId: "f-1", parentId: "a-orche",
      kind: "managed_subagent", role: "mgr", title: "接口文档专项整理", statusSummary: "缺少一份输入文档",
      state: "blocked", takingOver: false, createdMs: NOW - 45_000, updatedMs: NOW,
      branch: "feat/docs-sync", engineProfile: "OMP", hasMStarView: false,
    },
    {
      id: "a-done", address: "local-mini/hc-drt-5", machineId: "local-mini", factoryId: "f-2", parentId: "a-mini",
      kind: "managed_subagent", role: "drt", title: "图标资源归档", statusSummary: "已全部归档完成",
      state: "done", takingOver: false, createdMs: NOW - 200_000, updatedMs: NOW,
      branch: "feat/icon-archive", engineProfile: "OMP", hasMStarView: false,
    },
    {
      id: "a-verify", address: "local/hc-drt-6", machineId: "local", factoryId: "f-1", parentId: "a-orche",
      kind: "managed_subagent", role: "drt", title: "深色配色一致性检查", statusSummary: "全站深色护眼色调核对完毕",
      state: "done", takingOver: false, createdMs: NOW - 90_000, updatedMs: NOW,
      branch: "feat/dark-colors", engineProfile: "OMP", hasMStarView: false,
    },
    {
      id: "a-mind", address: "local/hc-mind-7", machineId: "local", factoryId: "f-1",
      kind: "managed_orche", role: "orche", title: "记忆库内核维护", statusSummary: "索引重建进行中",
      alias: "mindcore", duty: "记忆库内核与检索", adoptionMode: "adopted_external",
      state: "working", takingOver: false, createdMs: NOW - 80_000, updatedMs: NOW,
      branch: "feat/index", engineProfile: "OMP", hasMStarView: false,
    },
    {
      id: "a-hub", address: "local/hc-hub-8", machineId: "local",
      kind: "external_hc", role: "external", title: "工作流桥接会话", statusSummary: "桥接状态观察",
      alias: "harness", duty: "工作流编排与视图桥接", adoptionMode: "readonly_external", isShellNoise: false,
      state: "working", takingOver: false, createdMs: NOW - 50_000, updatedMs: NOW,
      branch: "feat/bridge", engineProfile: "OMP", hasMStarView: false,
    },
    {
      id: "a-mini", address: "local-mini/hc-mini-9", machineId: "local-mini", factoryId: "f-2",
      kind: "managed_orche", role: "orche", title: "远端构建巡检", statusSummary: "构建流水线推进中",
      alias: "mini-runner", duty: "远端构建与冒烟回归", adoptionMode: "managed",
      state: "working", takingOver: false, createdMs: NOW - 60_000, updatedMs: NOW,
      branch: "main", engineProfile: "OMP", hasMStarView: false,
    },
    {
      id: "s-zsh-1", address: "local/term-s1", machineId: "local",
      kind: "external_hc", role: "external", title: "zsh 会话 01", statusSummary: "空闲",
      isShellNoise: true, agentKind: "zsh",
      state: "idle", takingOver: false, createdMs: null, updatedMs: null, hasMStarView: false,
    },
    {
      id: "s-zsh-2", address: "local/term-s2", machineId: "local",
      kind: "external_hc", role: "external", title: "zsh 会话 02", statusSummary: "空闲",
      isShellNoise: true, agentKind: "zsh",
      state: "idle", takingOver: false, createdMs: null, updatedMs: null, hasMStarView: false,
    },
    {
      id: "s-zsh-3", address: "local-mini/term-s3", machineId: "local-mini",
      kind: "external_hc", role: "external", title: "zsh 会话 03", statusSummary: "空闲",
      isShellNoise: true, agentKind: "zsh",
      state: "idle", takingOver: false, createdMs: null, updatedMs: null, hasMStarView: false,
    },
  ],
  exchanges: [
    {
      pairKey: "a-mind::a-orche", actorAId: "a-mind", actorBId: "a-orche", count: 4, bidirectional: true,
      latestDirection: "a_to_b", latestAtMs: NOW - 30_000, latestKind: "sync",
      latestSummary: "检索快照进度同步", crossSpace: false,
    },
    {
      pairKey: "a-mini::a-orche", actorAId: "a-mini", actorBId: "a-orche", count: 3, bidirectional: false,
      latestDirection: "b_to_a", latestAtMs: NOW - 40_000, latestKind: "task",
      latestSummary: "构建冒烟任务派发", crossSpace: true,
    },
    {
      pairKey: "a-hub::a-taking", actorAId: "a-hub", actorBId: "a-taking", count: 2, bidirectional: true,
      latestDirection: "a_to_b", latestAtMs: NOW - 50_000, latestKind: "verdict",
      latestSummary: "中继心跳结论回报", crossSpace: true,
    },
    {
      pairKey: "a-orche::a-taking", actorAId: "a-orche", actorBId: "a-taking", count: 5, bidirectional: true,
      latestDirection: "a_to_b", latestAtMs: NOW - 20_000, latestKind: "report",
      latestSummary: "异常接管协作同步", crossSpace: true,
    },
    {
      pairKey: "a-hub::a-mini", actorAId: "a-hub", actorBId: "a-mini", count: 1, bidirectional: false,
      latestDirection: "a_to_b", latestAtMs: NOW - 60_000, latestKind: "memo",
      latestSummary: "远端心跳备忘", crossSpace: true,
    },
    {
      pairKey: "a-blocked::a-worker", actorAId: "a-blocked", actorBId: "a-worker", count: 3, bidirectional: true,
      latestDirection: "a_to_b", latestAtMs: NOW - 25_000, latestKind: "verdict",
      latestSummary: "配色方案核验同步", crossSpace: false,
    },
  ],
  recentExchanges: [
    {
      id: "ex-r1", fromActorId: "a-mind", toActorId: "a-orche", fromAlias: "mindcore", toAlias: "factory",
      protocol: "hc_envelope", kind: "sync", summary: "检索快照进度同步", body: "sync: 进度正常",
      occurredAtMs: NOW - 30_000,
    },
    {
      id: "ex-r2", fromActorId: "a-orche", toActorId: "a-mind", fromAlias: "factory", toAlias: "mindcore",
      protocol: "chief_route", kind: "verdict", summary: "已收悉并复核", body: "verify: 继续推进",
      occurredAtMs: NOW - 20_000,
    },
  ],
  decisions: [
    {
      id: "d-1", factoryId: "f-1", actorId: "a-worker", title: "首页主色调选暖色还是冷色？",
      summary: "两套视觉方向都已出预览，按你的审美挑一个。",
      options: [
        { id: "warm", label: "暖色更有活力", impactSummary: "首页按钮与强调色偏暖橙" },
        { id: "cool", label: "冷色更沉稳", impactSummary: "首页按钮与强调色偏海蓝" },
      ],
      createdMs: NOW - 60_000, previewUrl: "http://127.0.0.1:4173/decision",
      bundleId: "bundle-dec-9", prRef: "PR-99", key: "decision-home-tone", revision: 3,
    },
  ],
  memories: [
    {
      scope: "factory", factoryId: "f-1", label: "mstar-factory · Mindcore 0.7.0",
      rev: 12, rememberedCount: 8, pendingCount: 2, notes: ["喜欢简洁排版"], liveConnected: true,
      candidates: [
        { id: "mc-1", scope: "factory", factoryId: "f-1", summary: "偏好留白多一点", kind: "preference", principal: "owner", source: "capture", status: "pending" },
      ],
    },
    {
      scope: "factory", factoryId: "f-2", label: "mstar-factory-docs · Mindcore 0.7.0",
      rev: 7, rememberedCount: 5, pendingCount: 1, notes: ["文档与代码同步更新"], liveConnected: true,
      candidates: [
        { id: "mc-2", scope: "factory", factoryId: "f-2", summary: "接口文档优先写示例", kind: "preference", principal: "owner", source: "capture", status: "pending" },
      ],
    },
    {
      scope: "hub", label: "跨项目共享偏好 · Mindcore 0.7.0",
      rev: 4, rememberedCount: 16, pendingCount: 0, notes: ["先给结论和效果"], candidates: [], liveConnected: true,
    },
  ],
  summary: {
    activeFactories: 2, runningActors: 1, externalActors: 1, pendingDecisions: 1,
    takingOverActors: 1, blockedActors: 1, filteredNoiseCount: 6,
  },
};

const SAMPLE_EVENTS: readonly SceneEventIR[] = [
  { id: "ev-1", kind: "actor_progressed", occurredAtMs: NOW - 1000, actorId: "a-orche", label: "首页布局已推进" },
];

const EMPTY_IR: FactorySceneIR = {
  schemaVersion: 1,
  generatedAtMs: NOW,
  machines: [],
  factories: [],
  actors: [],
  exchanges: [],
  recentExchanges: [],
  decisions: [],
  memories: [],
  summary: {
    activeFactories: 0, runningActors: 0, externalActors: 0, pendingDecisions: 0,
    takingOverActors: 0, blockedActors: 0, filteredNoiseCount: 0,
  },
};

const themeId = signal<SceneRendererId>("factory-soft-dashboard");
const detailMode = signal(false);
const assistantName = signal("小星");
const useCustomTheme = signal(false);
const actionLog = signal<readonly string[]>([]);
const extraEvents = signal<readonly SceneEventIR[]>([]);
const controlledSubActor = signal<string | null | undefined>(undefined);
const emptyIr = signal(false);
const controlledFocusAttention = signal(false);
let emitSeq = 0;

const record = (entry: string) => actionLog.set([...actionLog(), entry]);

const allEvents = (): readonly SceneEventIR[] => [...SAMPLE_EVENTS, ...extraEvents()];

const emitExchangeObserved = () => {
  emitSeq += 1;
  const fromActorId = emitSeq % 2 === 1 ? "a-taking" : "a-mind";
  const toActorId = "a-orche";
  record(`emit-exchange:${emitSeq}`);
  extraEvents.set([
    ...extraEvents(),
    {
      id: `ex-ev-${emitSeq}`,
      kind: "exchange_observed",
      occurredAtMs: Date.now(),
      fromActorId,
      toActorId,
      exchangeId: `ex-rec-${emitSeq}`,
      exchangeKind: "sync",
      protocol: "hc_envelope",
      label: "协作消息到达",
    },
  ]);
};

const emitRealHubEvent = (shape: "hub-chief-address" | "hub-chief-child" | "bare-from" | "alias-from") => {
  emitSeq += 1;
  const base = {
    id: `hub-ex-ev-${emitSeq}`,
    kind: "exchange_observed" as const,
    occurredAtMs: Date.now(),
    exchangeId: `hub-ex-rec-${emitSeq}`,
  };
  const event: SceneEventIR =
    shape === "hub-chief-address"
      ? {
          ...base,
          actorId: "hub-chief",
          fromActorId: "hub-chief",
          toActorId: "local/hc-mind-7",
          relatedActorId: "local/hc-mind-7",
          exchangeKind: "task",
          protocol: "chief_route",
          label: "直发消息",
        }
      : shape === "hub-chief-child"
        ? {
            ...base,
            actorId: "hub-chief",
            fromActorId: "hub-chief",
            toActorId: "a-worker",
            exchangeKind: "task",
            protocol: "chief_route",
            label: "直发子节点",
          }
        : shape === "bare-from"
          ? {
              ...base,
              fromActorId: "hc-mind-7",
              toActorId: "local/hc-orche-1",
              exchangeKind: "sync",
              protocol: "hc_envelope",
              label: "裸地址段回报",
            }
          : {
              ...base,
              fromActorId: "mindcore",
              toActorId: "a-orche",
              exchangeKind: "sync",
              protocol: "hc_envelope",
              label: "别名回报",
            };
  record(`emit-real-hub:${shape}:${emitSeq}`);
  extraEvents.set([...extraEvents(), event]);
};

const ACTIONS: SceneRenderActions = {
  onSelectActor: (actorId) => record(`select-actor:${actorId}`),
  onSelectDecision: (decisionId) => record(`select-decision:${decisionId}`),
  onSelectMemory: (factoryId) => record(`select-memory:${factoryId}`),
  onOpenPreview: (url) => record(`preview:${url}`),
  onTakeOver: (actorId) => record(`takeover:${actorId}`),
  onHandBack: (actorId) => record(`handback:${actorId}`),
  onJumpDecision: (decisionId) => record(`jump-decision:${decisionId}`),
  onZoomChange: (zoomPercent) => record(`zoom:${zoomPercent}`),
  onSelectExchange: (pair) => record(`select-exchange:${[pair.actorAId, pair.actorBId].sort().join("::")}`),
  onEnterSubCanvas: (actorId) => record(`enter-sub-canvas:${actorId}`),
  onExitSubCanvas: () => record("exit-sub-canvas"),
  onFocusAttentionChange: (enabled) => record(`focus-attention:${String(enabled)}`),
  onCollabFlowChange: (enabled) => record(`collab-flow:${String(enabled)}`),
  onReduceMotionChange: (enabled) => record(`reduce-motion:${String(enabled)}`),
  onQuickAtMention: (actorId) => record(`quick-at:${actorId}`),
};

function CustomPixelRoom(props: SceneRendererProps): JSX.Element {
  return (
    <View testID="scene-custom-theme" class="gap-2 p-3">
      <Text class="text-ink">{`自定义小屋看到 ${props.ir.actors.length} 个事项与 ${props.ir.decisions.length} 件拍板`}</Text>
      <Button
        testID="custom-theme-pick"
        accessibilityLabel="选择首个事项"
        onPress={() => props.actions.onSelectActor(props.ir.actors[0].id)}
        class="rounded-(--radius-sm) border border-edge px-2 py-1"
      >
        <Text class="text-accent">选首个事项</Text>
      </Button>
    </View>
  );
}

const CUSTOM_THEME: SceneRenderer = {
  id: "custom-pixel-room",
  label: "像素小屋原型",
  Component: CustomPixelRoom,
  render(ir, events, actions, detailMode): JSX.Element {
    return CustomPixelRoom({ ir, events, actions, detailMode });
  },
};

registerSceneRenderer(CUSTOM_THEME);

function renderHarness() {
  return (
    <View class="h-full w-full bg-surface">
      <View class="flex-row flex-wrap items-center gap-1 border-b border-edge bg-surface-raised px-2 py-1">
        <Button testID="btn-theme-dashboard" accessibilityLabel="切换到全局看板主题" onPress={() => { useCustomTheme.set(false); themeId.set("factory-soft-dashboard"); }}>
          <Text class="text-(length:--text-label) text-ink">切看板主题</Text>
        </Button>
        <Button testID="btn-theme-list" accessibilityLabel="切换到列表主题" onPress={() => { useCustomTheme.set(false); themeId.set("plain-list"); }}>
          <Text class="text-(length:--text-label) text-ink">切列表主题</Text>
        </Button>
        <Button testID="btn-detail-mode" accessibilityLabel="切换显示详情" onPress={() => detailMode.set(!detailMode())}>
          <Text class="text-(length:--text-label) text-ink">显示详情</Text>
        </Button>
        <Button testID="btn-assistant-xingzai" onPress={() => assistantName.set("星仔")}>
          <Text class="text-(length:--text-label) text-ink">星仔</Text>
        </Button>
        <Button testID="btn-custom-theme" accessibilityLabel="渲染扩展主题" onPress={() => useCustomTheme.set(true)}>
          <Text class="text-(length:--text-label) text-ink">扩展主题</Text>
        </Button>
        <Button testID="btn-emit-exchange" accessibilityLabel="模拟协作事件" onPress={emitExchangeObserved}>
          <Text class="text-(length:--text-label) text-ink">新往来</Text>
        </Button>
        <Button
          testID="btn-emit-hub-chief-address"
          onPress={() => emitRealHubEvent("hub-chief-address")}
        >
          <Text class="text-(length:--text-label) text-ink">hub-chief直发地址</Text>
        </Button>
        <Button testID="btn-emit-hub-chief-child" onPress={() => emitRealHubEvent("hub-chief-child")}>
          <Text class="text-(length:--text-label) text-ink">hub-chief直发子节点</Text>
        </Button>
        <Button testID="btn-emit-bare-from" onPress={() => emitRealHubEvent("bare-from")}>
          <Text class="text-(length:--text-label) text-ink">裸地址段事件</Text>
        </Button>
        <Button testID="btn-emit-alias-from" onPress={() => emitRealHubEvent("alias-from")}>
          <Text class="text-(length:--text-label) text-ink">别名来源事件</Text>
        </Button>
        <Button testID="btn-controlled-enter-sub" accessibilityLabel="宿主进入子画布" onPress={() => controlledSubActor.set("a-mind")}>
          <Text class="text-(length:--text-label) text-ink">进子画布</Text>
        </Button>
        <Button testID="btn-controlled-exit-sub" accessibilityLabel="宿主退出子画布" onPress={() => controlledSubActor.set(null)}>
          <Text class="text-(length:--text-label) text-ink">退子画布</Text>
        </Button>
        <Button testID="btn-toggle-empty-ir" accessibilityLabel="切换空项目 IR" onPress={() => emptyIr.set(!emptyIr())}>
          <Text class="text-(length:--text-label) text-ink">空项目</Text>
        </Button>
        <Button testID="btn-focus-attention" accessibilityLabel="宿主切换仅看需处理" onPress={() => controlledFocusAttention.set(!controlledFocusAttention())}>
          <Text class="text-(length:--text-label) text-ink">需处理</Text>
        </Button>
      </View>
      <Text testID="harness-meta" class="px-2 py-1 text-(length:--text-label) text-ink-faint">
        {`${CUSTOM_THEME.id}:${sceneRendererById(CUSTOM_THEME.id).label}`}
      </Text>
      <Text testID="action-log" class="px-2 py-1 text-(length:--text-label) text-ink-faint">
        {actionLog().join("|") || "none"}
      </Text>
      {useCustomTheme()
        ? (
          <SceneRendererSurface
            rendererId={CUSTOM_THEME.id}
            ir={SAMPLE_IR}
            events={allEvents()}
            actions={ACTIONS}
            assistantName={assistantName()}
            detailMode={detailMode()}
          />
        )
        : (
          <SceneRendererSurface
            rendererId={themeId()}
            ir={emptyIr() ? EMPTY_IR : SAMPLE_IR}
            events={allEvents()}
            actions={{
              ...ACTIONS,
              subCanvasActorId: controlledSubActor(),
              focusAttention: controlledFocusAttention(),
            }}
            assistantName={assistantName()}
            detailMode={detailMode()}
          />
        )}
    </View>
  );
}

function mountEntry(pureCapture: boolean) {
  mount(() => (
    <Window
      id="scene-renderer-test"
      title="SceneRenderer test"
      defaultSize={{ width: 1440, height: 960 }}
      minSize={{ width: 720, height: 560 }}
    >
      {pureCapture ? (
        <View class="h-full w-full bg-surface">
          <SceneRendererSurface
            rendererId="factory-soft-dashboard"
            ir={SAMPLE_IR}
            events={allEvents()}
            actions={ACTIONS}
            assistantName={assistantName()}
            detailMode={false}
          />
        </View>
      ) : renderHarness()}
    </Window>
  ));
}

Storage.getItem("mstar.p2.pureCapture")
  .then((value) => mountEntry(value === "1"))
  .catch(() => mountEntry(false));
