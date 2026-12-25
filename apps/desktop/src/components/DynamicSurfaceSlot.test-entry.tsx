import { Scroll, Text, View, mount, signal } from "nsh";
import { Button } from "nsh/base";
import { Window } from "nsh/desktop";
import { DynamicSurfaceSlot } from "./DynamicSurfaceSlot";
import type { DynamicSurfaceContext } from "../console-state-ports";
import type { FactoryClusterItem, L2DecisionCardItem } from "../console-state-v3";
import type { LiveRefDataSource } from "../openui/live-ref";
import {
  parseOpenUIReply,
  type OpenUIBoardOutcome,
  type OpenUIFallbackOutcome,
  type SanitizedOpenUINode,
} from "../openui/parser";
import type { OpenUISurfaceItem } from "../openui/OpenUISurfaceRenderer";
import { ActionBar } from "../openui/presets";
import type { RawOpenUIActionInput, SafeOpenUIAction } from "../openui/actions";

type HarnessMode =
  | "empty"
  | "custom"
  | "full-board"
  | "action-bar-defense"
  | "fallback";

const mode = signal<HarnessMode>("empty");
const narrow = signal(false);
const pinned = signal(false);
const lastEvent = signal("none");

function makeLiveSource(opts: {
  readonly statusText: string;
  readonly elapsed: string;
  readonly mindRev: number;
  readonly activeWorkers: number;
  readonly resolvedOptionId: string | null;
}): LiveRefDataSource {
  const clusters: readonly FactoryClusterItem[] = [
    {
      id: "mstar",
      name: "mstar-factory",
      repoLabel: "repo:mstar-factory",
      featured: true,
      status: opts.resolvedOptionId ? "running" : "attention",
      statusText: opts.statusText,
      pendingL2Count: opts.resolvedOptionId ? 0 : 1,
      activeWorkerCount: opts.activeWorkers,
      hasOpenAlarm: opts.resolvedOptionId === null,
      mind: {
        id: "mind:mstar",
        factoryId: "mstar",
        label: "Mindcore · factory:mstar",
        rev: opts.mindRev,
        cognitionCount: 4,
        cognitionNotes: ["保持零预选红线"],
        candidates: [
          {
            id: "cand-1",
            principal: "orche-1",
            source: "capture",
            kind: "constraint",
            text: "仅使用语义令牌",
            status: "pending",
          },
        ],
        liveConnected: true,
      },
      lanes: [
        {
          id: "lane-1",
          orche: {
            id: "mstar:o1",
            factoryId: "mstar",
            parentId: "mind:mstar",
            kind: "orche",
            roleLabel: "研发",
            title: "OpenUI 动态画板",
            addr: "t201",
            harness: "OMP (oh-my-pi)",
            model: "default-high",
            worktree: "feat/v03-openui-dynamic-canvas",
            status: opts.resolvedOptionId ? "running" : "attention",
            statusText: opts.statusText,
            elapsed: opts.elapsed,
            hetero: false,
            brief: "验证 12 个预设组件与 Live-Ref 零 Token 水合。",
            l2CardId: "card-l2-1",
            hasMStarView: true,
            mstarViewLabel: "打开 MStar View",
            files: [],
            snippet: "",
            diff: "",
          },
          workers: Array.from({ length: opts.activeWorkers }, (_, idx) => ({
            id: `mstar:w${idx + 1}`,
            factoryId: "mstar",
            parentId: "mstar:o1",
            kind: "worker" as const,
            roleLabel: "前端",
            title: `渲染子任务 ${idx + 1}`,
            addr: `t20${idx + 2}`,
            harness: "Codex",
            model: "gpt-5-codex",
            worktree: "feat/v03-openui-dynamic-canvas",
            status: "running" as const,
            statusText: "运行中",
            elapsed: opts.elapsed,
            hetero: idx === 0,
            brief: "构建动态看板预设。",
            l2CardId: null,
            hasMStarView: false,
            mstarViewLabel: null,
            files: [],
            snippet: "",
            diff: "",
          })),
        },
      ],
    },
  ];

  const pendingL2Cards: readonly L2DecisionCardItem[] = [
    {
      id: "card-l2-1",
      factoryId: "mstar",
      nodeId: "mstar:o1",
      shortLabel: "发布看板预设",
      tone: "attention",
      badge: "L2 待拍板 · 需确认",
      title: "mstar-factory：确认发布动态看板预设",
      action: "将 12 个预设组件接入画布插槽",
      target: "mstar-factory",
      scope: "DynamicSurfaceSlot 渲染层",
      risk: "仅影响受控白名单区域",
      reversible: "可随时收起或取消钉住",
      options: [
        { id: "opt-approve", label: "确认接入", detail: "按当前白名单渲染" },
        { id: "opt-hold", label: "暂缓接入", detail: "保持静态空槽" },
      ],
      selectedOptionId: null,
      resolvedOptionId: opts.resolvedOptionId,
      resolvedAt: opts.resolvedOptionId ? "19:35" : null,
      bundle: "bundle-openui-1",
    },
  ];

  return {
    clusters,
    pendingL2Cards,
    gateEvents: [{ id: "g1", at: "19:30", text: "gate-ok", zeroToken: true }],
    selectedFactoryId: "mstar",
    selectedNodeId: "mstar:o1",
    updatedAt: "2026-12-25T19:30:00Z",
  };
}

const liveSource = signal<LiveRefDataSource>(
  makeLiveSource({
    statusText: "待确认",
    elapsed: "03:12",
    mindRev: 7,
    activeWorkers: 2,
    resolvedOptionId: null,
  }),
);

const SURFACE_CTX: DynamicSurfaceContext = {
  view: "canvas",
  selectedFactoryId: "mstar",
  selectedNodeId: "mstar:o1",
  assistantName: "小星",
};

const FULL_BOARD_ROOT: SanitizedOpenUINode = {
  type: "element",
  typeName: "CanvasBoard",
  partial: false,
  props: {
    boardId: "board-full-1",
    title: "全量 12 组件动态看板",
    subtitle: "Factory Soft Dark 实时态势视图",
    summary: "所有运行数据由 Live-Ref 零 Token 驱动",
    children: [
      {
        type: "element",
        typeName: "MetricStrip",
        partial: false,
        props: {
          items: [
            { label: "工厂状态", value: "LLM旧值", queryRef: "factory.live?factoryId=mstar" },
            { label: "活跃 Worker", value: 99, queryRef: "factory.live?factoryId=mstar" },
            { label: "主线耗时", value: "99:99", queryRef: "orche.live?factoryId=mstar&laneId=lane-1" },
            { label: "心智版本", value: "rev 0", queryRef: "mind.candidates?factoryId=mstar" },
            { label: "待拍板 L2", value: 99, queryRef: "inbox.pending?factoryId=mstar" },
          ],
        },
      },
      {
        type: "element",
        typeName: "SplitGrid",
        partial: false,
        props: {
          columns: 2,
          children: [
            {
              type: "element",
              typeName: "FactoryLiveCard",
              partial: false,
              props: {
                factoryId: "mstar",
                title: "工厂实时快照",
                note: "仅展示真实观测数据",
                queryRef: "factory.live?factoryId=mstar",
              },
            },
            {
              type: "element",
              typeName: "MindCandidateCard",
              partial: false,
              props: {
                factoryId: "mstar",
                title: "项目心智快照",
                queryRef: "mind.candidates?factoryId=mstar",
              },
            },
          ],
        },
      },
      {
        type: "element",
        typeName: "CompareTable",
        partial: false,
        props: {
          caption: "方案对比表",
          columns: ["方案", "白名单", "零预选"],
          rows: [
            ["受控 12 组件", true, true],
            ["任意 HTML", false, false],
          ],
        },
      },
      {
        type: "element",
        typeName: "DecisionCard",
        partial: false,
        props: {
          cardId: "card-l2-1",
          bundle: "bundle-openui-1",
          title: "确认发布动态看板预设",
          action: "将 12 个预设组件接入画布插槽",
          target: "mstar-factory",
          scope: "DynamicSurfaceSlot 渲染层",
          risk: "仅影响受控白名单区域",
          reversible: "可随时收起或取消钉住",
          options: [
            { id: "opt-approve", label: "确认接入", detail: "按当前白名单渲染" },
            { id: "opt-hold", label: "暂缓接入", detail: "保持静态空槽" },
          ],
        },
      },
      {
        type: "element",
        typeName: "Checklist",
        partial: false,
        props: {
          title: "发布前检查",
          items: [
            { label: "语义令牌校验", status: "pass", detail: "无硬编码色值" },
            { label: "待人工拍板", status: "warn", detail: "等待确认选项" },
            { label: "禁止外部链接", status: "blocked", detail: "已拦截" },
            { label: "桌面视觉巡检", status: "pending" },
          ],
        },
      },
      {
        type: "element",
        typeName: "Timeline",
        partial: false,
        props: {
          title: "关键事件时间线",
          items: [
            { at: "19:20", label: "核心解析层完成", tone: "positive" },
            { at: "19:30", label: "渲染预设接入中", detail: "12 个受控组件", tone: "info" },
          ],
        },
      },
      {
        type: "element",
        typeName: "Callout",
        partial: false,
        props: {
          tone: "info",
          title: "安全说明",
          body: "未通过白名单校验的动作不会渲染到界面。",
        },
      },
      {
        type: "element",
        typeName: "ArtifactLink",
        partial: false,
        props: {
          label: "在浏览器打开 MStar View",
          targetType: "mstar_view",
          factoryId: "mstar",
          nodeId: "mstar:o1",
          planId: "72-v03-openui-dynamic-canvas",
        },
      },
      {
        type: "element",
        typeName: "ActionBar",
        partial: false,
        props: {
          actions: [
            { label: "打开 MStar View", action: "open_mstar_view", tone: "primary", params: { factoryId: "mstar", nodeId: "mstar:o1" } },
            { label: "查看心智", action: "inspect_mind", tone: "secondary", params: { factoryId: "mstar" } },
            { label: "钉住", action: "pin_board", tone: "ghost", params: { boardId: "board-full-1" } },
            { label: "收起看板", action: "dismiss_board", tone: "ghost", params: { boardId: "board-full-1" } },
            { label: "追问助手", action: "@ToAssistant", tone: "secondary", params: { message: "展开当前风险" } },
          ],
        },
      },
    ],
  },
};

const FULL_BOARD_OUTCOME: OpenUIBoardOutcome = {
  kind: "board",
  surfaceId: "surf-full",
  dsl: "root = CanvasBoard(title: \"全量 12 组件动态看板\")",
  root: FULL_BOARD_ROOT,
  title: "全量 12 组件动态看板",
  warnings: [
    {
      code: "UNKNOWN_COMPONENT_DROPPED",
      component: "ArbitraryHtml",
      message: "Dropped unknown component.",
    },
  ],
  liveRefs: [
    { name: "factory.live", factoryId: "mstar", raw: "factory.live?factoryId=mstar" },
    { name: "orche.live", factoryId: "mstar", laneId: "lane-1", raw: "orche.live?factoryId=mstar&laneId=lane-1" },
    { name: "mind.candidates", factoryId: "mstar", raw: "mind.candidates?factoryId=mstar" },
    { name: "inbox.pending", factoryId: "mstar", raw: "inbox.pending?factoryId=mstar" },
  ],
  componentCount: 12,
  streaming: false,
};

const parsedFallback = parseOpenUIReply({
  source: "assistant",
  surfaceId: "surf-bad",
  text: "```openui\nroot = BrokenWidget(\n```",
});

const FALLBACK_OUTCOME: OpenUIFallbackOutcome =
  parsedFallback.kind === "fallback"
    ? parsedFallback
    : {
        kind: "fallback",
        surfaceId: "surf-bad",
        dsl: "root = BrokenWidget(",
        reason: "no valid CanvasBoard root parsed",
        summary: "未能渲染动态画板。",
        warnings: [],
      };

const UNSAFE_ACTION_BAR_ITEMS: readonly (SafeOpenUIAction | RawOpenUIActionInput)[] = [
  {
    label: "危险硬编码拍板",
    action: "decide_l2",
    tone: "danger",
    params: { cardId: "card-l2-1", optionId: "opt-approve" },
  },
  {
    label: "合法查看心智",
    action: "inspect_mind",
    tone: "secondary",
    params: { factoryId: "mstar" },
  },
];

function currentSurfaces(): readonly OpenUISurfaceItem[] {
  if (mode() === "full-board") {
    return [{ surfaceId: "surf-full", outcome: FULL_BOARD_OUTCOME, pinned: pinned() }];
  }
  if (mode() === "fallback") {
    return [{ surfaceId: "surf-bad", outcome: FALLBACK_OUTCOME, pinned: false }];
  }
  return [];
}

mount(() => (
  <Window
    id="dynamic-surface-slot-test"
    title="DynamicSurfaceSlot test"
    defaultSize={{ width: 980, height: 760 }}
    minSize={{ width: 720, height: 560 }}
  >
    <View class="h-full w-full bg-surface">
      <View class="flex-row flex-wrap items-center gap-1 border-b border-edge bg-surface-raised px-2 py-1">
        <Button testID="mode-empty" onPress={() => mode.set("empty")}>
          <Text class="text-(length:--text-label) text-ink">empty</Text>
        </Button>
        <Button testID="mode-custom" onPress={() => mode.set("custom")}>
          <Text class="text-(length:--text-label) text-ink">custom</Text>
        </Button>
        <Button testID="mode-full" onPress={() => mode.set("full-board")}>
          <Text class="text-(length:--text-label) text-ink">full</Text>
        </Button>
        <Button testID="mode-action-defense" onPress={() => mode.set("action-bar-defense")}>
          <Text class="text-(length:--text-label) text-ink">defense</Text>
        </Button>
        <Button testID="mode-fallback" onPress={() => mode.set("fallback")}>
          <Text class="text-(length:--text-label) text-ink">fallback</Text>
        </Button>
        <Button testID="toggle-narrow" onPress={() => narrow.set(!narrow())}>
          <Text class="text-(length:--text-label) text-ink">narrow</Text>
        </Button>
        <Button
          testID="bump-live"
          onPress={() =>
            liveSource.set(
              makeLiveSource({
                statusText: "运行中",
                elapsed: "09:45",
                mindRev: 12,
                activeWorkers: 4,
                resolvedOptionId: null,
              }),
            )
          }
        >
          <Text class="text-(length:--text-label) text-ink">bump-live</Text>
        </Button>
        <Button
          testID="resolve-live-l2"
          onPress={() =>
            liveSource.set(
              makeLiveSource({
                statusText: "运行中",
                elapsed: "10:02",
                mindRev: 12,
                activeWorkers: 4,
                resolvedOptionId: "opt-approve",
              }),
            )
          }
        >
          <Text class="text-(length:--text-label) text-ink">resolve-l2</Text>
        </Button>
        <Text testID="last-event" class="text-(length:--text-label) text-accent">
          {lastEvent()}
        </Text>
      </View>

      <Scroll class="flex-1 p-3">
        <Text testID="slot-host-ready" class="text-(length:--text-label) text-ink-faint">
          host-ready
        </Text>

        {mode() === "custom" ? (
          <DynamicSurfaceSlot
            context={SURFACE_CTX}
            render={(ctx) => (
              <Text testID="custom-surface-text">
                {`surface:${ctx.view}:${ctx.assistantName}`}
              </Text>
            )}
          />
        ) : mode() === "action-bar-defense" ? (
          <View testID="defense-host" class="mt-2">
            <ActionBar
              actions={UNSAFE_ACTION_BAR_ITEMS}
              onAction={(act) => lastEvent.set(`defense-act:${act.action}`)}
            />
          </View>
        ) : (
          <DynamicSurfaceSlot
            context={SURFACE_CTX}
            surfaces={currentSurfaces()}
            liveSource={liveSource()}
            narrow={narrow()}
            onAction={(action, meta) => {
              if (action.action === "decide_l2") {
                lastEvent.set(
                  `decide:${meta.originComponent}:${meta.decisionCardId}:${meta.decisionOptionId}:${String(meta.humanConfirmed)}:${meta.source}`,
                );
              } else if (action.action === "@ToAssistant") {
                lastEvent.set(`ask:${String(action.params.message ?? "")}`);
              } else {
                lastEvent.set(
                  `action:${meta.originComponent}:${action.action}:${String(action.params.factoryId ?? action.params.boardId ?? "")}`,
                );
              }
            }}
            onPinToggle={(surfaceId, nextPinned) => {
              pinned.set(nextPinned);
              lastEvent.set(`pin:${surfaceId}:${String(nextPinned)}`);
            }}
            onDismiss={(surfaceId) => lastEvent.set(`dismiss:${surfaceId}`)}
          />
        )}
      </Scroll>
    </View>
  </Window>
));
