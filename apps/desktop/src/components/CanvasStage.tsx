import { Canvas, Scroll, Text, View, signal, type PanEvent } from "nsh";
import { Button } from "nsh/base";
import theme from "../../theme.json";
import type { DynamicSurfaceContext } from "../console-state-ports";
import type { LiveRefDataSource } from "../openui/live-ref";
import type {
  OpenUIActionHandler,
  OpenUISurfaceItem,
} from "../openui/OpenUISurfaceRenderer";
import {
  clampZoom,
  formatNodeHeading,
  type CanvasNodeItem,
  type CanvasNodeStatus,
  type FactoryClusterItem,
  type PetBubbleState,
} from "../console-state-v3";
import { bossRoleLabel, bossStatusLabel } from "../console-state-copy";
import { DynamicSurfaceSlot } from "./DynamicSurfaceSlot";

interface CanvasStagePetSentinel {
  readonly bubble: PetBubbleState;
  readonly onOpen: () => void;
}

interface CanvasStageProps {
  readonly clusters: readonly FactoryClusterItem[];
  readonly selectedNodeId: string | null;
  readonly selectedMindFactoryId?: string | null;
  readonly zoom: number;
  readonly panX: number;
  readonly panY: number;
  readonly onZoomChange: (zoom: number) => void;
  readonly onPanChange: (panX: number, panY: number) => void;
  readonly onResetView: () => void;
  readonly onSelectNode: (nodeId: string, mode: "brief" | "mind") => void;
  readonly onCreateFactory?: () => void;
  readonly dynamicSurfaceContext?: DynamicSurfaceContext;
  readonly dynamicSurfaces?: readonly OpenUISurfaceItem[];
  readonly liveSource?: LiveRefDataSource;
  readonly openuiDecisionSelections?: Readonly<Record<string, string | null>>;
  readonly onSelectOpenUIDecisionOption?: (key: string, optionId: string) => void;
  readonly onOpenUIAction?: OpenUIActionHandler;
  readonly onPinSurface?: (surfaceId: string, nextPinned: boolean) => void;
  readonly onDismissSurface?: (surfaceId: string) => void;
  readonly petSentinel?: CanvasStagePetSentinel;
  readonly narrow?: boolean;
  readonly appearance?: "dark" | "light";
  readonly detailMode?: boolean;
}

function nodeRoleLabel(node: CanvasNodeItem, detailMode: boolean): string {
  if (node.kind === "orche") return bossRoleLabel("orche", detailMode);
  return bossRoleLabel(node.roleLabel, detailMode);
}

const PAN_LIMIT = 960;
const FOCUS_RING = "focus-visible:ring-2 focus-visible:ring-focus";
const TOOL_BUTTON = `min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-2.5 py-1 ${FOCUS_RING}`;

const STATUS_SYMBOL: Readonly<Record<CanvasNodeStatus, string>> = {
  running: "●",
  attention: "▲",
  blocked: "■",
  done: "✓",
};

const STATUS_DOT_BG: Readonly<Record<CanvasNodeStatus, string>> = {
  running: "bg-accent",
  attention: "bg-warn",
  blocked: "bg-danger",
  done: "bg-positive",
};

const STATUS_CARD_BORDER: Readonly<Record<CanvasNodeStatus, string>> = {
  running: "border-edge",
  attention: "border-warn",
  blocked: "border-danger",
  done: "border-positive",
};

const STATUS_PILL_TONE: Readonly<Record<CanvasNodeStatus, string>> = {
  running: "border-accent bg-bubble text-accent",
  attention: "border-warn bg-surface text-warn",
  blocked: "border-danger bg-surface text-danger",
  done: "border-positive bg-surface text-positive",
};

const STATUS_NOTE_TONE: Readonly<Record<CanvasNodeStatus, string>> = {
  running: "border-edge bg-surface text-ink-dim",
  attention: "border-warn bg-surface text-warn",
  blocked: "border-danger bg-surface text-danger",
  done: "border-positive bg-surface text-positive",
};

const STATUS_NOTE_TEXT: Readonly<Record<CanvasNodeStatus, string>> = {
  running: "text-ink-dim",
  attention: "text-warn",
  blocked: "text-danger",
  done: "text-positive",
};

type AppearanceMode = "dark" | "light";
type ThemePalette = typeof theme.cssVars.dark;

function paletteFor(appearance: AppearanceMode | undefined): ThemePalette {
  return theme.cssVars[appearance ?? "dark"];
}

function canvasStatusColor(status: CanvasNodeStatus, palette: ThemePalette): string {
  switch (status) {
    case "running":
      return palette.accent;
    case "attention":
      return palette.warn;
    case "blocked":
      return palette.danger;
    case "done":
      return palette.positive;
  }
}

function clampPan(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(Math.min(PAN_LIMIT, Math.max(-PAN_LIMIT, value)));
}

function shortHarness(harness: string): string {
  const idx = harness.indexOf(" ");
  return idx > 0 ? harness.slice(0, idx) : harness;
}

function MindToLaneConnectors(props: {
  readonly laneCount: number;
  readonly stacked: boolean;
  readonly appearance?: AppearanceMode;
}) {
  return props.laneCount <= 0 ? null : (
    <Canvas
      accessibilityElementsHidden
      class="h-7 w-full shrink-0"
      draw={(cx, size) => {
        const width = size.width;
        const height = size.height;
        if (width <= 0 || height <= 0) return;

        const accent = paletteFor(props.appearance).accent;
        cx.save();
        cx.strokeStyle = accent;
        cx.fillStyle = accent;
        cx.lineWidth = 1.8;

        const count = props.laneCount;
        const cols = props.stacked ? 1 : Math.min(2, count);

        for (let idx = 0; idx < count; idx++) {
          const anchorFrac = count === 1 ? 0.5 : 0.28 + 0.44 * (idx % 2);
          const colIdx = cols === 1 ? 0 : idx % cols;
          const targetFrac = cols === 1 ? 0.5 : (colIdx + 0.5) / cols;

          const sx = width * anchorFrac;
          const sy = 2;
          const ex = width * targetFrac;
          const ey = height - 2;
          const cy1 = sy + (ey - sy) * 0.45;
          const cy2 = ey - (ey - sy) * 0.45;

          cx.beginPath();
          cx.moveTo(sx, sy);
          cx.bezierCurveTo(sx, cy1, ex, cy2, ex, ey);
          cx.stroke();

          cx.beginPath();
          cx.arc(sx, sy, 3, 0, Math.PI * 2);
          cx.fill();

          cx.beginPath();
          cx.arc(ex, ey, 2.8, 0, Math.PI * 2);
          cx.fill();
        }
        cx.restore();
      }}
    />
  );
}

function LaneToWorkerConnectors(props: {
  readonly workers: readonly CanvasNodeItem[];
  readonly appearance?: AppearanceMode;
}) {
  return props.workers.length <= 0 ? null : (
    <Canvas
      accessibilityElementsHidden
      class="h-6 w-full shrink-0"
      draw={(cx, size) => {
        const width = size.width;
        const height = size.height;
        if (width <= 0 || height <= 0) return;

        const palette = paletteFor(props.appearance);
        const count = props.workers.length;
        const sx = width / 2;
        const sy = 2;
        const ey = height - 2;
        const cy1 = sy + (ey - sy) * 0.5;
        const cy2 = ey - (ey - sy) * 0.5;

        cx.save();
        cx.lineWidth = 1.6;

        const drawDot = (ex: number, color: string) => {
          cx.fillStyle = color;
          cx.beginPath();
          cx.arc(ex, ey, 2.5, 0, Math.PI * 2);
          cx.fill();
        };

        // Pass 1: same-engine (!worker.hetero) workers MUST draw solid lines.
        // Keep dash state untouched until all solid paths finish on macOS Canvas.
        for (let i = 0; i < count; i++) {
          const worker = props.workers[i];
          if (worker.hetero) continue;
          const color = canvasStatusColor(worker.status, palette);
          const ex = width * ((i + 0.5) / count);

          cx.strokeStyle = color;
          cx.beginPath();
          cx.moveTo(sx, sy);
          cx.bezierCurveTo(sx, cy1, ex, cy2, ex, ey);
          cx.stroke();
          drawDot(ex, color);
        }

        // Pass 2: cross-engine (worker.hetero === true) workers use isolated dashed lines.
        for (let i = 0; i < count; i++) {
          const worker = props.workers[i];
          if (!worker.hetero) continue;
          const color = canvasStatusColor(worker.status, palette);
          const ex = width * ((i + 0.5) / count);

          cx.save();
          cx.strokeStyle = color;
          cx.setLineDash([4, 3]);
          cx.beginPath();
          cx.moveTo(sx, sy);
          cx.bezierCurveTo(sx, cy1, ex, cy2, ex, ey);
          cx.stroke();
          cx.restore();

          drawDot(ex, color);
        }
        cx.restore();
      }}
    />
  );
}

function StatusPill(props: {
  readonly status: CanvasNodeStatus;
  readonly label: string;
}) {
  return (
    <View
      class={`flex-row items-center gap-1 rounded-(--radius-full) border px-2 py-0.5 ${STATUS_PILL_TONE[props.status]}`}
    >
      <Text accessibilityElementsHidden class="text-(length:--text-label)">
        {STATUS_SYMBOL[props.status]}
      </Text>
      <Text class="text-(length:--text-label) font-semibold">{props.label}</Text>
    </View>
  );
}

function LegendItem(props: {
  readonly symbol: string;
  readonly label: string;
  readonly toneClass: string;
}) {
  return (
    <View class="flex-row items-center gap-1">
      <Text accessibilityElementsHidden class={`text-(length:--text-label) ${props.toneClass}`}>
        {props.symbol}
      </Text>
      <Text class="text-(length:--text-label) text-ink-faint">{props.label}</Text>
    </View>
  );
}

function WorkerCard(props: {
  readonly worker: CanvasNodeItem;
  readonly selected: boolean;
  readonly detailMode?: boolean;
  readonly onSelect: () => void;
}) {
  const borderClass = () =>
    props.selected
      ? "border-accent bg-bubble"
      : props.worker.hetero
        ? "border-accent bg-surface-raised"
        : `${STATUS_CARD_BORDER[props.worker.status]} bg-surface-raised`;

  return (
    <Button
      testID={`node-${props.worker.id}`}
      accessibilityLabel={`${props.worker.title} ${props.worker.roleLabel} ${props.worker.statusText}`}
      onPress={props.onSelect}
      class={`min-h-9 min-w-0 flex-1 rounded-(--radius-sm) border px-2.5 py-2 ${borderClass()} ${FOCUS_RING}`}
      style={{
        minWidth: 120,
        ...(props.worker.hetero ? { borderStyle: "dashed" as const } : {}),
      }}
    >
      <View class="w-full gap-1">
        <View class="flex-row items-center gap-1.5">
          <View
            class={`h-2 w-2 shrink-0 rounded-(--radius-full) ${STATUS_DOT_BG[props.worker.status]}`}
          />
          <Text class="min-w-0 flex-1 text-(length:--text-label) font-semibold text-ink">
            {props.worker.title}
          </Text>
        </View>
        <View class="flex-row flex-wrap items-center gap-x-1 gap-y-0.5">
          <Text class="text-(length:--text-label) text-ink-faint">
            {nodeRoleLabel(props.worker, props.detailMode === true)}
          </Text>
          {props.detailMode ? (
            <>
              <Text class="text-(length:--text-label) text-ink-faint">·</Text>
              <Text class="text-(length:--text-label) text-ink-faint">
                {shortHarness(props.worker.harness)}
              </Text>
              {props.worker.addr.trim().length > 0 ? (
                <>
                  <Text class="text-(length:--text-label) text-ink-faint">·</Text>
                  <Text class="text-(length:--text-label) text-ink-faint">
                    {props.worker.addr}
                  </Text>
                </>
              ) : null}
            </>
          ) : null}
        </View>
        <View class="flex-row flex-wrap items-center gap-1.5">
          <StatusPill
            status={props.worker.status}
            label={bossStatusLabel(props.worker.status, props.detailMode === true)}
          />
          {props.worker.hetero ? (
            <View class="rounded-(--radius-full) border border-accent bg-bubble px-1.5 py-0.5">
              <Text class="text-(length:--text-label) font-semibold text-accent">跨引擎</Text>
            </View>
          ) : null}
          <Text class="text-(length:--text-label) text-ink-faint">
            {`已运行 ${props.worker.elapsed}`}
          </Text>
        </View>
      </View>
    </Button>
  );
}

function FactoryClusterCard(props: {
  readonly cluster: FactoryClusterItem;
  readonly selectedNodeId: string | null;
  readonly selectedMindFactoryId: string | null | undefined;
  readonly narrow: boolean;
  readonly multiCluster: boolean;
  readonly appearance?: AppearanceMode;
  readonly detailMode?: boolean;
  readonly onSelectNode: (nodeId: string, mode: "brief" | "mind") => void;
}) {
  const pendingCandidates = () =>
    props.cluster.mind.candidates.filter((item) => item.status === "pending").length;
  const detailMode = () => props.detailMode === true;
  const isMindSelected = () =>
    props.selectedMindFactoryId === props.cluster.id ||
    props.selectedNodeId === props.cluster.mind.id;
  const stackedLanes = () => props.narrow || props.cluster.lanes.length <= 1;

  return (
    <View
      testID={`factory-cluster-${props.cluster.id}`}
      class={`rounded-(--radius-lg) border p-4 ${
        props.cluster.featured ? "border-accent bg-surface" : "border-edge bg-surface"
      }`}
      style={
        props.multiCluster && !props.narrow
          ? {
              flexGrow: props.cluster.featured ? 2 : 1,
              flexBasis: props.cluster.featured ? 520 : 320,
              minWidth: 280,
            }
          : { width: "100%" }
      }
    >
      <View class="mb-3 flex-row flex-wrap items-center justify-between gap-2">
        <View class="flex-row flex-wrap items-center gap-2">
          <Text class="text-(length:--text-heading) font-semibold text-ink">
            {props.cluster.name}
          </Text>
          <View class="rounded-(--radius-full) border border-edge bg-surface-raised px-2 py-0.5">
            <Text class="text-(length:--text-label) text-ink-faint">
              {props.cluster.repoLabel}
            </Text>
          </View>
          <StatusPill
            status={props.cluster.status}
            label={bossStatusLabel(props.cluster.status, detailMode())}
          />
        </View>
        <Text class="text-(length:--text-label) text-ink-faint">
          {detailMode()
            ? `${props.cluster.lanes.length} 条并发 orche · 共享 1 个 Factory Mind`
            : `${props.cluster.lanes.length} 条产线在推进`}
        </Text>
      </View>

      <Button
        testID={`node-mind-${props.cluster.id}`}
        accessibilityLabel={
          detailMode()
            ? `${props.cluster.mind.label}，${pendingCandidates()} 条待归并候选`
            : `项目偏好与经验，${pendingCandidates()} 条新经验等你点头`
        }
        onPress={() => props.onSelectNode(props.cluster.mind.id, "mind")}
        class={`min-h-9 w-full rounded-(--radius-md) border px-3.5 py-3 ${
          isMindSelected()
            ? "border-accent bg-bubble"
            : "border-accent bg-surface-raised"
        } ${FOCUS_RING}`}
      >
        <View class="w-full min-w-0 gap-1.5">
          <View class="flex-row items-center gap-2">
            <Text accessibilityElementsHidden class="shrink-0 text-(length:--text-label) text-accent">
              ◉
            </Text>
            <Text class="min-w-0 flex-1 text-(length:--text-copy) font-semibold text-accent">
              {detailMode() ? props.cluster.mind.label : "项目偏好与经验"}
            </Text>
          </View>
          <View class="w-full min-w-0 flex-row flex-wrap items-center gap-1.5">
            {detailMode() ? (
              <>
                <View class="rounded-(--radius-full) border border-warn bg-surface px-2 py-0.5">
                  <Text class="text-(length:--text-label) font-semibold text-warn">
                    {`${pendingCandidates()} 条待归并候选 (capture)`}
                  </Text>
                </View>
                <View class="rounded-(--radius-full) border border-edge bg-surface px-2 py-0.5">
                  <Text class="text-(length:--text-label) font-semibold text-ink-dim">
                    {`Knowledge rev ${props.cluster.mind.rev}`}
                  </Text>
                </View>
                <View class="rounded-(--radius-full) border border-edge bg-surface px-2 py-0.5">
                  <Text class="text-(length:--text-label) font-semibold text-ink-dim">
                    {`Cognition ${props.cluster.mind.cognitionCount} 条生效判断`}
                  </Text>
                </View>
              </>
            ) : (
              <Text class="text-(length:--text-label) font-semibold text-ink-dim">
                {`已记住 ${props.cluster.mind.cognitionCount} 条偏好 · ${pendingCandidates()} 条新经验等你点头`}
              </Text>
            )}
          </View>
          <Text class="text-(length:--text-label) text-ink-faint">
            {detailMode()
              ? "多进程直享：mindcore-nshm（Hub 直连）+ 并发 orche 经 mindcore-mcp/cli（recall·read·capture）· 零 Unix Socket / 零 daemon"
              : "团队共享这份偏好与经验，不用反复交代。"}
          </Text>
        </View>
      </Button>

      <MindToLaneConnectors
        laneCount={props.cluster.lanes.length}
        stacked={stackedLanes()}
        appearance={props.appearance}
      />

      {props.cluster.lanes.length === 0 ? (
        <View class="mt-2 rounded-(--radius-md) border border-edge bg-surface-raised px-3 py-2">
          <Text class="text-(length:--text-label) text-ink-faint">
            {detailMode() ? "当前工厂暂无活跃并发 orche 产线。" : "当前团队暂无进行中的产线。"}
          </Text>
        </View>
      ) : (
        <View class={stackedLanes() ? "flex-col gap-3" : "flex-row flex-wrap gap-3"}>
          {props.cluster.lanes.map((lane) => (
            <View
              class="min-w-0"
              style={
                stackedLanes()
                  ? { width: "100%" }
                  : { flexGrow: 1, flexBasis: 240, minWidth: 220 }
              }
            >
              <Button
                testID={`node-${lane.orche.id}`}
                accessibilityLabel={`${lane.orche.title} ${bossStatusLabel(lane.orche.status, detailMode())} ${lane.orche.elapsed}`}
                onPress={() => props.onSelectNode(lane.orche.id, "brief")}
                class={`min-h-9 w-full rounded-(--radius-md) border px-3 py-2.5 ${
                  props.selectedNodeId === lane.orche.id
                    ? "border-accent bg-bubble"
                    : `${STATUS_CARD_BORDER[lane.orche.status]} bg-surface-raised`
                } ${FOCUS_RING}`}
              >
                <View class="w-full gap-1.5">
                  <View class="flex-row flex-wrap items-center justify-between gap-2">
                    <View class="min-w-0 flex-row items-center gap-1.5">
                      <View
                        class={`h-2 w-2 shrink-0 rounded-(--radius-full) ${STATUS_DOT_BG[lane.orche.status]}`}
                      />
                      <Text class="min-w-0 text-(length:--text-copy) font-semibold text-ink">
                        {lane.orche.title}
                      </Text>
                      {detailMode() && formatNodeHeading(lane.orche.title, lane.orche.addr) !==
                      lane.orche.title.trim() ? (
                        <Text class="shrink-0 text-(length:--text-label) text-ink-faint">
                          {`(${lane.orche.addr.trim()})`}
                        </Text>
                      ) : null}
                    </View>
                    <StatusPill
                      status={lane.orche.status}
                      label={`${bossStatusLabel(lane.orche.status, detailMode())} · ${lane.orche.elapsed}`}
                    />
                  </View>
                  <View class="flex-row flex-wrap items-center gap-2">
                    <Text class="text-(length:--text-label) text-ink-faint">
                      {nodeRoleLabel(lane.orche, detailMode())}
                    </Text>
                    {detailMode() ? (
                      <>
                        <View class="rounded-(--radius-sm) border border-edge bg-surface px-1.5 py-0.5">
                          <Text class="text-(length:--text-label) text-ink-dim">
                            {lane.orche.worktree}
                          </Text>
                        </View>
                        <Text class="text-(length:--text-label) text-ink-faint">
                          {lane.orche.harness}
                        </Text>
                      </>
                    ) : null}
                  </View>
                  {lane.orche.brief.length > 0 ? (
                    <View
                      class={`rounded-(--radius-sm) border px-2 py-1 ${STATUS_NOTE_TONE[lane.orche.status]}`}
                    >
                      <Text
                        class={`text-(length:--text-label) ${STATUS_NOTE_TEXT[lane.orche.status]}`}
                      >
                        {lane.orche.brief}
                      </Text>
                    </View>
                  ) : null}
                </View>
              </Button>

              {lane.workers.length > 0 ? (
                <View class="w-full">
                  <LaneToWorkerConnectors
                    workers={lane.workers}
                    appearance={props.appearance}
                  />
                  <View class="flex-row flex-wrap gap-2">
                    {lane.workers.map((worker) => (
                      <WorkerCard
                        worker={worker}
                        selected={props.selectedNodeId === worker.id}
                        detailMode={detailMode()}
                        onSelect={() => props.onSelectNode(worker.id, "brief")}
                      />
                    ))}
                  </View>
                </View>
              ) : null}
            </View>
          ))}
        </View>
      )}
    </View>
  );
}

/**
 * Main interactive topology canvas aligned with `hub-canvas-p2.html@p2`.
 * Uses static native `<Canvas>` bezier connectors colored strictly from `theme.json`,
 * supports zoom/pan/reset, and degrades cleanly to a stacked single column on narrow widths.
 */
export function CanvasStage(props: CanvasStageProps) {
  const panStart = signal<{ readonly x: number; readonly y: number } | null>(null);
  const safeZoom = () => clampZoom(props.zoom);
  const safePanX = () => clampPan(props.panX);
  const safePanY = () => clampPan(props.panY);
  const isNarrow = () => props.narrow === true;
  const orderedClusters = () => [
    ...props.clusters.filter((cluster) => cluster.featured),
    ...props.clusters.filter((cluster) => !cluster.featured),
  ];

  const handlePanStart = () => {
    panStart.set({ x: safePanX(), y: safePanY() });
  };

  const handlePanEnd = (event: PanEvent) => {
    const start = panStart();
    panStart.set(null);
    if (event.cancelled || start === null) return;
    if (Math.abs(event.translation.x) < 2 && Math.abs(event.translation.y) < 2) return;
    props.onPanChange(
      clampPan(start.x + event.translation.x),
      clampPan(start.y + event.translation.y),
    );
  };

  const runningLanes = () =>
    props.clusters.reduce(
      (sum, cluster) => sum + cluster.lanes.filter((lane) => lane.orche.status === "running").length,
      0,
    );

  const bubbleBorderClass = () => {
    const tone = props.petSentinel?.bubble.bubbleTone;
    if (tone === "blocked") return "border-danger";
    if (tone === "urgent") return "border-warn";
    return "border-edge-strong";
  };

  const badgeBgClass = () => {
    const tone = props.petSentinel?.bubble.badgeTone;
    if (tone === "blocked" || tone === "attention") return "bg-warn";
    return "bg-positive";
  };

  return (
    <View testID="canvas-stage" class="min-h-0 flex-1 flex-col bg-surface font-sans">
      <View
        testID="canvas-toolbar"
        class="flex-row flex-wrap items-center justify-between gap-2 border-b border-edge bg-surface-raised px-3.5 py-2"
      >
        <View class="flex-row items-center gap-1.5">
          <Button
            testID="canvas-zoom-out"
            accessibilityLabel="缩小画布"
            disabled={safeZoom() <= 0.5}
            onPress={() => props.onZoomChange(clampZoom(safeZoom() - 0.1))}
            class={TOOL_BUTTON}
          >
            <Text class="text-(length:--text-label) font-semibold text-ink">−</Text>
          </Button>
          <View class="min-w-12 items-center justify-center px-1">
            <Text
              testID="canvas-zoom-readout"
              class="text-(length:--text-label) font-semibold text-ink-dim"
            >
              {`${Math.round(safeZoom() * 100)}%`}
            </Text>
          </View>
          <Button
            testID="canvas-zoom-in"
            accessibilityLabel="放大画布"
            disabled={safeZoom() >= 1.5}
            onPress={() => props.onZoomChange(clampZoom(safeZoom() + 0.1))}
            class={TOOL_BUTTON}
          >
            <Text class="text-(length:--text-label) font-semibold text-ink">+</Text>
          </Button>
          <Button
            testID="canvas-reset-view"
            accessibilityLabel="重置视图"
            onPress={props.onResetView}
            class={TOOL_BUTTON}
          >
            <Text class="text-(length:--text-label) font-semibold text-ink-dim">重置视图</Text>
          </Button>
        </View>

        <View class="flex-row flex-wrap items-center gap-3">
          <LegendItem symbol="●" label={props.detailMode ? "运行中" : "进行中"} toneClass="text-accent" />
          <LegendItem symbol="▲" label={props.detailMode ? "待拍板 L2" : "等你拿主意"} toneClass="text-warn" />
          <LegendItem symbol="■" label={props.detailMode ? "阻塞" : "卡住了"} toneClass="text-danger" />
          <LegendItem symbol="✓" label="已完成" toneClass="text-positive" />
          <View class="flex-row items-center gap-1.5">
            <View class="h-0.5 w-4 rounded-(--radius-full) bg-accent" />
            <Text class="text-(length:--text-label) text-ink-faint">
              {props.detailMode ? "同一 Factory Mind 共享连线" : "团队共享偏好连线"}
            </Text>
          </View>
        </View>
      </View>

      <Scroll
        testID="canvas-viewport"
        class="min-h-0 flex-1 bg-surface"
        onPanStart={isNarrow() ? undefined : handlePanStart}
        onPanEnd={isNarrow() ? undefined : handlePanEnd}
      >
        <View
          class="p-4 pb-6"
          style={{
            transform: [
              { translateX: safePanX() },
              { translateY: safePanY() },
              { scale: safeZoom() },
            ],
            transformOrigin: "0 0",
          }}
        >
          {orderedClusters().length === 0 ? (
            <View
              testID="canvas-empty"
              class="items-center justify-center gap-3 rounded-(--radius-lg) border border-edge bg-surface-raised px-6 py-10"
            >
              <Text class="text-(length:--text-copy) text-ink-dim">
                暂无工厂，创建一个工厂后即可在画布中查看产线与心智拓扑。
              </Text>
              {props.onCreateFactory ? (
                <Button
                  testID="canvas-create-factory"
                  onPress={props.onCreateFactory}
                  class={`min-h-9 items-center justify-center rounded-(--radius-sm) border border-accent bg-accent px-4 py-2 ${FOCUS_RING}`}
                >
                  <Text class="text-(length:--text-label) font-semibold text-primary-ink">
                    + 新建工厂
                  </Text>
                </Button>
              ) : null}
            </View>
          ) : (
            <View class="gap-4">
              <View
                testID="canvas-boss-summary"
                class="flex-row flex-wrap items-center gap-3 rounded-(--radius-md) border border-edge bg-surface-raised px-3 py-2"
              >
                <Text class="text-(length:--text-label) font-semibold text-accent">此刻全局速览</Text>
                <Text class="text-(length:--text-label) text-ink-dim">
                  {`${runningLanes()} 条线在推进`}
                </Text>
              </View>
              <View
                class={
                  isNarrow() || orderedClusters().length === 1
                    ? "flex-col gap-4"
                    : "flex-row flex-wrap items-start gap-4"
                }
              >
                {orderedClusters().map((cluster) => (
                  <FactoryClusterCard
                    cluster={cluster}
                    selectedNodeId={props.selectedNodeId}
                    selectedMindFactoryId={props.selectedMindFactoryId}
                    narrow={isNarrow()}
                    multiCluster={orderedClusters().length > 1}
                    appearance={props.appearance}
                    detailMode={props.detailMode}
                    onSelectNode={props.onSelectNode}
                  />
                ))}
              </View>
            </View>
          )}

          <DynamicSurfaceSlot
            context={props.dynamicSurfaceContext}
            surfaces={props.dynamicSurfaces}
            liveSource={props.liveSource}
            narrow={isNarrow()}
            decisionSelections={props.openuiDecisionSelections}
            onSelectDecisionOption={props.onSelectOpenUIDecisionOption}
            onAction={props.onOpenUIAction}
            onPinToggle={props.onPinSurface}
            onDismiss={props.onDismissSurface}
          />
        </View>
      </Scroll>

      {props.petSentinel || !isNarrow() ? (
        <View
          testID="canvas-footer-bar"
          class="shrink-0 flex-row flex-wrap items-center justify-between gap-2 border-t border-edge bg-surface-raised px-3 py-2"
        >
          {props.petSentinel ? (
            <Button
              testID="canvas-pet-bubble"
              accessibilityLabel={props.petSentinel.bubble.bubbleText}
              onPress={props.petSentinel.onOpen}
              class={`min-h-9 flex-row items-center gap-2 rounded-(--radius-md) border bg-surface px-3 py-1.5 ${bubbleBorderClass()} ${FOCUS_RING}`}
              style={{ maxWidth: isNarrow() ? 320 : 420 }}
            >
              {props.petSentinel.bubble.badgeCount > 0 ? (
                <View
                  class={`min-w-5 items-center justify-center rounded-(--radius-full) px-1.5 py-0.5 ${badgeBgClass()}`}
                >
                  <Text class="text-(length:--text-label) font-semibold text-primary-ink">
                    {String(props.petSentinel.bubble.badgeCount)}
                  </Text>
                </View>
              ) : null}
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-(length:--text-label) font-semibold text-ink">
                  {props.petSentinel.bubble.bubbleText}
                </Text>
                <Text class="text-(length:--text-label) text-ink-faint">
                  {props.petSentinel.bubble.bubbleMeta}
                </Text>
              </View>
            </Button>
          ) : (
            <View />
          )}

          {isNarrow() ? null : (
            <View
              testID="canvas-hint"
              class="shrink-0 rounded-(--radius-full) border border-edge bg-surface px-3 py-1"
            >
              <Text class="text-(length:--text-label) text-ink-faint">
                拖拽空白处平移 · 点击任意节点展开简报抽屉
              </Text>
            </View>
          )}
        </View>
      ) : null}
    </View>
  );
}
