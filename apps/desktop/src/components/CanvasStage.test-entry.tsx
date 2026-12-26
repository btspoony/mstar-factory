import { Text, View, mount, signal } from "nsh";
import { Button } from "nsh/base";
import { Window } from "nsh/desktop";
import type { DynamicSurfaceContext } from "../console-state-ports";
import type {
  FactoryClusterItem,
  L2DecisionCardItem,
  PetBubbleState,
} from "../console-state-v3";
import type { LiveRefDataSource } from "../openui/live-ref";
import type { OpenUISurfaceItem } from "../openui/OpenUISurfaceRenderer";
import { parseOpenUIReply } from "../openui/parser";
import { CanvasStage } from "./CanvasStage";
import { DynamicSurfaceSlot } from "./DynamicSurfaceSlot";
import { ListFallbackView } from "./ListFallbackView";

type HarnessMode = "canvas" | "canvas-openui" | "empty" | "list" | "slot-empty" | "slot-custom";

const mode = signal<HarnessMode>("canvas");
const narrow = signal(false);
const zoom = signal(1);
const panX = signal(0);
const panY = signal(0);
const selectedNodeId = signal<string | null>(null);
const selectedMindFactoryId = signal<string | null>(null);
const lastEvent = signal("none");
const liveRev = signal(7);
const surfacePinned = signal(false);
const surfaceDismissed = signal(false);
const detailMode = signal(false);

const SAMPLE_CLUSTERS: readonly FactoryClusterItem[] = [
  {
    id: "mstar",
    name: "mstar-factory",
    repoLabel: "repo:mstar-factory",
    featured: true,
    status: "attention",
    statusText: "待确认",
    pendingL2Count: 1,
    activeWorkerCount: 2,
    hasOpenAlarm: true,
    mind: {
      id: "mind:mstar",
      factoryId: "mstar",
      label: "Mindcore · factory:mstar",
      rev: 7,
      cognitionCount: 4,
      cognitionNotes: ["保留单进程 NSHM 共享事实"],
      candidates: [
        {
          id: "cand-1",
          principal: "orche-1",
          source: "capture",
          kind: "constraint",
          text: "禁用伪进度百分比",
          status: "pending",
        },
        {
          id: "cand-2",
          principal: "orche-2",
          source: "capture",
          kind: "note",
          text: "已完成归并记录",
          status: "promoted",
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
          title: "Canvas 主线",
          addr: "t201",
          harness: "OMP (oh-my-pi)",
          model: "default-high",
          worktree: "feat/v03-canvas-ui",
          status: "attention",
          statusText: "待确认",
          elapsed: "12:30",
          hetero: false,
          brief: "等待确认 V3 画布主视图方案。",
          l2CardId: "alarm-1",
          hasMStarView: false,
          mstarViewLabel: null,
          files: [],
          snippet: "",
          diff: "",
        },
        workers: [
          {
            id: "mstar:w1",
            factoryId: "mstar",
            parentId: "mstar:o1",
            kind: "worker",
            roleLabel: "前端",
            title: "视图渲染",
            addr: "t202",
            harness: "Codex",
            model: "gpt-5-codex",
            worktree: "feat/v03-canvas-ui",
            status: "running",
            statusText: "运行中",
            elapsed: "04:15",
            hetero: true,
            brief: "实现拓扑连线与缩放栏。",
            l2CardId: null,
            hasMStarView: false,
            mstarViewLabel: null,
            files: [],
            snippet: "",
            diff: "",
          },
          {
            id: "mstar:w2",
            factoryId: "mstar",
            parentId: "mstar:o1",
            kind: "worker",
            roleLabel: "验真",
            title: "单测校验",
            addr: "t203",
            harness: "OMP (oh-my-pi)",
            model: "default-high",
            worktree: "feat/v03-canvas-ui",
            status: "done",
            statusText: "已结束",
            elapsed: "02:40",
            hetero: false,
            brief: "完成状态投影测试。",
            l2CardId: null,
            hasMStarView: false,
            mstarViewLabel: null,
            files: [],
            snippet: "",
            diff: "",
          },
        ],
      },
      {
        id: "lane-2",
        orche: {
          id: "mstar:o2",
          factoryId: "mstar",
          parentId: "mind:mstar",
          kind: "orche",
          roleLabel: "管理",
          title: "独立巡检",
          addr: "t204",
          harness: "Claude Code",
          model: "claude-sonnet-4",
          worktree: "audit/v03",
          status: "blocked",
          statusText: "阻塞",
          elapsed: "08:05",
          hetero: false,
          brief: "等待上游桥接接口。",
          l2CardId: null,
          hasMStarView: false,
          mstarViewLabel: null,
          files: [],
          snippet: "",
          diff: "",
        },
        workers: [],
      },
    ],
  },
  {
    id: "docs",
    name: "docs-site",
    repoLabel: "repo:docs-site",
    featured: false,
    status: "running",
    statusText: "运行中",
    pendingL2Count: 0,
    activeWorkerCount: 1,
    hasOpenAlarm: false,
    mind: {
      id: "mind:docs",
      factoryId: "docs",
      label: "Mindcore · factory:docs",
      rev: 2,
      cognitionCount: 1,
      cognitionNotes: [],
      candidates: [],
      liveConnected: false,
    },
    lanes: [
      {
        id: "lane-d1",
        orche: {
          id: "docs:o1",
          factoryId: "docs",
          parentId: "mind:docs",
          kind: "orche",
          roleLabel: "专家",
          title: "文档校对",
          addr: "t301",
          harness: "DSH",
          model: "dsh-default",
          worktree: "fix/typos",
          status: "running",
          statusText: "运行中",
          elapsed: "01:12",
          hetero: false,
          brief: "校对中文说明文档。",
          l2CardId: null,
          hasMStarView: false,
          mstarViewLabel: null,
          files: [],
          snippet: "",
          diff: "",
        },
        workers: [],
      },
    ],
  },
];

const SAMPLE_L2_CARDS: readonly L2DecisionCardItem[] = [
  {
    id: "alarm-1",
    factoryId: "mstar",
    nodeId: "mstar:o1",
    shortLabel: "确认画布方案",
    tone: "attention",
    badge: "L2 待拍板 · 告警确认",
    title: "mstar-factory：确认画布主视图方案",
    action: "确认如何处理该工厂告警",
    target: "mstar-factory",
    scope: "告警编号 alarm-1",
    risk: "确认已知悉仅关闭提醒",
    reversible: "可随时重新查看记录",
    options: [
      { id: "ack", label: "确认已知悉", detail: "仅记录" },
      { id: "hold", label: "暂缓处理", detail: "保持现状" },
    ],
    selectedOptionId: null,
    resolvedOptionId: null,
    resolvedAt: null,
  },
];

const SAMPLE_BUBBLE: PetBubbleState = {
  badgeCount: 1,
  badgeTone: "attention",
  bubbleText: "小星：1 项待拍板 · 确认画布方案",
  bubbleMeta: "点击展开 小星 主线并直达拍板卡",
  bubbleTone: "urgent",
  captionText: "小星 · 桌宠 overlay",
};

const SURFACE_CTX: DynamicSurfaceContext = {
  view: "canvas",
  selectedFactoryId: "mstar",
  selectedNodeId: "mstar:o1",
  assistantName: "小星",
};

const OPENUI_SAMPLE_REPLY = `\`\`\`openui
root = CanvasBoard("画布集成看板", [
  MetricStrip([
    { label: "工厂数", value: "live", queryRef: "factory.live" }
  ]),
  MindCandidateCard("mstar", "Mindcore 实时候选", "mind.candidates?factoryId=mstar"),
  ActionBar([
    { label: "打开心智", action: "inspect_mind", tone: "secondary", params: { factoryId: "mstar" } },
    { label: "固定画板", action: "pin_board", tone: "ghost" }
  ])
], "来自 Live-Ref 实时回填")
\`\`\``;

const parsedSample = parseOpenUIReply({
  text: OPENUI_SAMPLE_REPLY,
  source: "assistant",
  surfaceId: "surf-canvas-1",
  streaming: false,
});

const dynamicSurfaces = (): readonly OpenUISurfaceItem[] => {
  if (surfaceDismissed() || (parsedSample.kind !== "board" && parsedSample.kind !== "fallback")) {
    return [];
  }
  return [
    {
      surfaceId: "surf-canvas-1",
      outcome: parsedSample,
      pinned: surfacePinned(),
      streaming: false,
    },
  ];
};

const liveClusters = (): readonly FactoryClusterItem[] =>
  SAMPLE_CLUSTERS.map((cluster) =>
    cluster.id === "mstar"
      ? { ...cluster, mind: { ...cluster.mind, rev: liveRev() } }
      : cluster,
  );

const liveSource = (): LiveRefDataSource => ({
  clusters: liveClusters(),
  pendingL2Cards: SAMPLE_L2_CARDS,
  selectedFactoryId: "mstar",
  selectedNodeId: selectedNodeId(),
});

mount(() => (
  <Window
    id="canvas-stage-test"
    title="CanvasStage test"
    defaultSize={{ width: 980, height: 680 }}
    minSize={{ width: 720, height: 560 }}
  >
    <View class="h-full w-full bg-surface">
      <View class="flex-row flex-wrap items-center gap-1 border-b border-edge bg-surface-raised px-2 py-1">
        <Button testID="mode-canvas" onPress={() => mode.set("canvas")}>
          <Text class="text-(length:--text-label) text-ink">canvas</Text>
        </Button>
        <Button testID="mode-canvas-openui" onPress={() => mode.set("canvas-openui")}>
          <Text class="text-(length:--text-label) text-ink">canvas-openui</Text>
        </Button>
        <Button testID="bump-mind-rev" onPress={() => liveRev.set(14)}>
          <Text class="text-(length:--text-label) text-ink">bump-rev</Text>
        </Button>
        <Button testID="mode-empty" onPress={() => mode.set("empty")}>
          <Text class="text-(length:--text-label) text-ink">empty</Text>
        </Button>
        <Button testID="mode-list" onPress={() => mode.set("list")}>
          <Text class="text-(length:--text-label) text-ink">list</Text>
        </Button>
        <Button testID="mode-slot-empty" onPress={() => mode.set("slot-empty")}>
          <Text class="text-(length:--text-label) text-ink">slot-empty</Text>
        </Button>
        <Button testID="mode-slot-custom" onPress={() => mode.set("slot-custom")}>
          <Text class="text-(length:--text-label) text-ink">slot-custom</Text>
        </Button>
        <Button testID="toggle-narrow" onPress={() => narrow.set(!narrow())}>
          <Text class="text-(length:--text-label) text-ink">narrow</Text>
        </Button>
        <Button testID="toggle-detail-mode" onPress={() => detailMode.set(!detailMode())}>
          <Text class="text-(length:--text-label) text-ink">detail</Text>
        </Button>
        <Text testID="last-event" class="text-(length:--text-label) text-accent">
          {lastEvent()}
        </Text>
      </View>

      {mode() === "canvas" ? (
        <CanvasStage
          clusters={SAMPLE_CLUSTERS}
          selectedNodeId={selectedNodeId()}
          selectedMindFactoryId={selectedMindFactoryId()}
          zoom={zoom()}
          panX={panX()}
          panY={panY()}
          narrow={narrow()}
          detailMode={detailMode()}
          dynamicSurfaceContext={SURFACE_CTX}
          petSentinel={{
            bubble: SAMPLE_BUBBLE,
            onOpen: () => lastEvent.set("pet:open"),
          }}
          onZoomChange={(next) => {
            zoom.set(next);
            lastEvent.set(`zoom:${Math.round(next * 100)}`);
          }}
          onPanChange={(x, y) => {
            panX.set(x);
            panY.set(y);
            lastEvent.set(`pan:${x},${y}`);
          }}
          onResetView={() => {
            zoom.set(1);
            panX.set(0);
            panY.set(0);
            lastEvent.set("reset");
          }}
          onSelectNode={(nodeId, selectMode) => {
            selectedNodeId.set(nodeId);
            selectedMindFactoryId.set(selectMode === "mind" ? nodeId.replace(/^mind:/, "") : null);
            lastEvent.set(`select:${selectMode}:${nodeId}`);
          }}
        />
      ) : null}

      {mode() === "canvas-openui" ? (
        <CanvasStage
          clusters={liveClusters()}
          selectedNodeId={selectedNodeId()}
          selectedMindFactoryId={selectedMindFactoryId()}
          zoom={zoom()}
          panX={panX()}
          panY={panY()}
          narrow={narrow()}
          detailMode={detailMode()}
          dynamicSurfaceContext={SURFACE_CTX}
          dynamicSurfaces={dynamicSurfaces()}
          liveSource={liveSource()}
          onOpenUIAction={(action, meta) => {
            if (action.action === "pin_board") surfacePinned.set(true);
            if (action.action === "dismiss_board") surfaceDismissed.set(true);
            lastEvent.set(`openui:${meta.originComponent}:${action.action}`);
          }}
          onPinSurface={(surfaceId, nextPinned) => {
            surfacePinned.set(nextPinned);
            lastEvent.set(`pin:${surfaceId}:${String(nextPinned)}`);
          }}
          onDismissSurface={(surfaceId) => {
            surfaceDismissed.set(true);
            lastEvent.set(`dismiss:${surfaceId}`);
          }}
          petSentinel={{
            bubble: SAMPLE_BUBBLE,
            onOpen: () => lastEvent.set("pet:open"),
          }}
          onZoomChange={(next) => zoom.set(next)}
          onPanChange={(x, y) => {
            panX.set(x);
            panY.set(y);
          }}
          onResetView={() => {
            zoom.set(1);
            panX.set(0);
            panY.set(0);
          }}
          onSelectNode={(nodeId, selectMode) => {
            selectedNodeId.set(nodeId);
            selectedMindFactoryId.set(selectMode === "mind" ? nodeId.replace(/^mind:/, "") : null);
          }}
        />
      ) : null}

      {mode() === "empty" ? (
        <CanvasStage
          clusters={[]}
          selectedNodeId={null}
          zoom={1}
          panX={0}
          panY={0}
          onZoomChange={() => {}}
          onPanChange={() => {}}
          onResetView={() => {}}
          onSelectNode={() => {}}
          onCreateFactory={() => lastEvent.set("create-factory")}
        />
      ) : null}

      {mode() === "list" ? (
        <ListFallbackView
          clusters={SAMPLE_CLUSTERS}
          pendingL2Cards={SAMPLE_L2_CARDS}
          detailMode={detailMode()}
          onInspectNode={(nodeId, inspectMode) =>
            lastEvent.set(`list-inspect:${inspectMode}:${nodeId}`)
          }
          onTakeover={(address, factoryId, nodeId) =>
            lastEvent.set(`list-takeover:${address}:${factoryId}:${nodeId}`)
          }
          onJumpL2={(cardId) => lastEvent.set(`list-jump:${cardId}`)}
        />
      ) : null}

      {mode() === "slot-empty" ? (
        <View testID="slot-host">
          <Text testID="slot-host-ready" class="text-(length:--text-label) text-ink-faint">
            slot-ready
          </Text>
          <DynamicSurfaceSlot context={SURFACE_CTX} />
        </View>
      ) : null}

      {mode() === "slot-custom" ? (
        <View testID="slot-host">
          <DynamicSurfaceSlot
            context={SURFACE_CTX}
            render={(ctx) => (
              <Text testID="custom-surface-text">
                {`surface:${ctx.view}:${ctx.assistantName}`}
              </Text>
            )}
          />
        </View>
      ) : null}
    </View>
  </Window>
));
