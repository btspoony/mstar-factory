import { Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { bossRoleLabel, bossStatusLabel } from "../console-state-copy";
import { DecorativeGlyph } from "./OnboardingView";
import {
  formatNodeHeading,
  type CanvasNodeItem,
  type CanvasNodeStatus,
  type FactoryClusterItem,
  type L2DecisionCardItem,
} from "../console-state-v3";

interface ListFallbackViewProps {
  readonly clusters: readonly FactoryClusterItem[];
  readonly pendingL2Cards: readonly L2DecisionCardItem[];
  readonly narrow?: boolean;
  readonly detailMode?: boolean;
  readonly onInspectNode: (nodeId: string, mode: "brief" | "mind") => void;
  readonly onTakeover: (address: string, factoryId: string, nodeId: string) => void;
  readonly onJumpL2: (cardId: string) => void;
  readonly onCreateProject?: () => void;
  readonly onReturnCanvas?: () => void;
}

const FOCUS_RING = "focus-visible:ring-2 focus-visible:ring-focus";
const ROW_BUTTON = `min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface px-2 py-1 hover:bg-surface-hover ${FOCUS_RING}`;
const NARROW_ROW_BUTTON = `min-h-8 flex-1 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface px-2 py-1 hover:bg-surface-hover ${FOCUS_RING}`;

const STATUS_SYMBOL: Readonly<Record<CanvasNodeStatus, string>> = {
  running: "●",
  attention: "▲",
  blocked: "■",
  done: "✓",
};

const STATUS_TONE: Readonly<Record<CanvasNodeStatus, string>> = {
  running: "border-accent bg-bubble text-accent",
  attention: "border-warn bg-surface text-warn",
  blocked: "border-danger bg-surface text-danger",
  done: "border-positive bg-surface text-positive",
};

function StatusChip(props: {
  readonly status: CanvasNodeStatus;
  readonly label: string;
}) {
  return (
    <View
      class={`flex-row items-center gap-1 self-start rounded-(--radius-full) border px-2 py-0.5 ${STATUS_TONE[props.status]}`}
    >
      <DecorativeGlyph glyph={STATUS_SYMBOL[props.status]} class="text-(length:--text-label)" />
      <Text class="text-(length:--text-label) font-semibold">{props.label}</Text>
    </View>
  );
}

interface ListRowModel {
  readonly key: string;
  readonly cluster: FactoryClusterItem;
  readonly node: CanvasNodeItem | null;
}

/**
 * Pure-text accessible table with full parity to the dashboard theme.
 * Keeps decisions, briefs, project preferences and takeover reachable without canvas gestures.
 */
export function ListFallbackView(props: ListFallbackViewProps) {
  const isNarrow = () => props.narrow === true;
  const detailMode = () => props.detailMode === true;
  const openL2Cards = () =>
    props.pendingL2Cards.filter((card) => card.resolvedOptionId === null);
  const rows = (): readonly ListRowModel[] => {
    const out: ListRowModel[] = [];
    for (const cluster of props.clusters) {
      if (cluster.lanes.length === 0) {
        out.push({ key: `factory-${cluster.id}`, cluster, node: null });
      }
      for (const lane of cluster.lanes) {
        out.push({ key: lane.orche.id, cluster, node: lane.orche });
        for (const worker of lane.workers) {
          out.push({ key: worker.id, cluster, node: worker });
        }
      }
    }
    return out;
  };

  const nodeTitle = (node: CanvasNodeItem) =>
    detailMode() ? formatNodeHeading(node.title, node.addr) : node.title;
  const nodeRole = (node: CanvasNodeItem) =>
    node.kind === "orche" ? "总管" : bossRoleLabel(node.roleLabel, detailMode());

  const actionButtons = (row: ListRowModel, narrow: boolean) => {
    const buttonClass = narrow ? NARROW_ROW_BUTTON : ROW_BUTTON;
    const node = row.node;
    if (node === null) {
      return (
        <Button
          testID={`list-mind-factory-${row.cluster.id}`}
          onPress={() => props.onInspectNode(row.cluster.mind.id, "mind")}
          class={buttonClass}
        >
          <Text class="text-(length:--text-label) font-semibold text-accent">偏好</Text>
        </Button>
      );
    }
    return (
      <>
        <Button
          testID={`list-inspect-${node.id}`}
          onPress={() => props.onInspectNode(node.id, "brief")}
          class={buttonClass}
        >
          <Text class="text-(length:--text-label) text-ink-dim">详情</Text>
        </Button>
        <Button
          testID={`list-takeover-${node.id}`}
          onPress={() => props.onTakeover(node.addr, row.cluster.id, node.id)}
          class={buttonClass}
        >
          <Text class="text-(length:--text-label) text-ink-dim">
            {narrow ? "接手" : "我来亲自接手"}
          </Text>
        </Button>
        <Button
          testID={`list-mind-${node.id}`}
          onPress={() => props.onInspectNode(row.cluster.mind.id, "mind")}
          class={buttonClass}
        >
          <Text class="text-(length:--text-label) text-accent">偏好</Text>
        </Button>
      </>
    );
  };

  const renderRow = (row: ListRowModel) => {
    const node = row.node;
    const status = node?.status ?? row.cluster.status;
    const statusLabel = bossStatusLabel(status, detailMode());
    const elapsed = node?.elapsed ?? "—";
    const role = node !== null ? nodeRole(node) : "—";
    const title = node !== null ? nodeTitle(node) : row.cluster.name;

    if (isNarrow()) {
      return (
        <View
          testID={node !== null ? `list-row-${node.id}` : `list-row-factory-${row.cluster.id}`}
          class="gap-2 rounded-(--radius-md) border border-edge bg-surface-raised p-3"
        >
          <View class="flex-row items-start justify-between gap-2">
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-(length:--text-copy) font-semibold text-ink">{title}</Text>
              <Text class="text-(length:--text-label) text-ink-faint">{row.cluster.name}</Text>
            </View>
            <StatusChip status={status} label={statusLabel} />
          </View>
          <Text class="text-(length:--text-label) text-ink-dim">
            {`${role} · ${row.cluster.repoLabel} · 真实已耗时 ${elapsed}`}
          </Text>
          {detailMode() && node !== null ? (
            <Text class="text-(length:--text-label) text-ink-faint">
              {`底层地址 ${node.addr} · 分支 ${node.worktree}`}
            </Text>
          ) : null}
          <View class="flex-row items-center gap-1.5 pt-0.5">
            {actionButtons(row, true)}
          </View>
        </View>
      );
    }

    return (
      <View
        testID={node !== null ? `list-row-${node.id}` : `list-row-factory-${row.cluster.id}`}
        class="flex-row items-center gap-2 border-b border-edge px-3 py-2.5"
      >
        <View class="min-w-0 flex-[1.3] gap-0.5">
          <Text class="text-(length:--text-label) font-semibold text-ink">{title}</Text>
          <Text class="text-(length:--text-label) text-ink-faint">{row.cluster.name}</Text>
        </View>
        <View class="min-w-0 flex-[0.9]">
          <Text class="text-(length:--text-label) text-ink-dim">{row.cluster.repoLabel}</Text>
        </View>
        <View class="min-w-0 flex-[0.6] gap-0.5">
          <Text class="text-(length:--text-label) text-ink-dim">{role}</Text>
          {node?.hetero ? (
            <Text class="text-(length:--text-label) text-accent">跨引擎</Text>
          ) : null}
        </View>
        <View class="min-w-0 flex-[0.9]">
          <StatusChip status={status} label={statusLabel} />
        </View>
        {detailMode() ? (
          <>
            <View class="min-w-0 flex-[1]">
              <Text class="text-(length:--text-label) text-ink-faint">{node?.addr ?? "—"}</Text>
            </View>
            <View class="min-w-0 flex-[0.9]">
              <Text class="text-(length:--text-label) text-ink-faint">{node?.worktree ?? "—"}</Text>
            </View>
          </>
        ) : null}
        <View class="min-w-0 flex-[0.7]">
          <Text class="text-(length:--text-label) text-ink-dim">{elapsed}</Text>
        </View>
        <View class="min-w-0 flex-[1.5] flex-row flex-wrap items-center gap-1.5">
          {actionButtons(row, false)}
        </View>
      </View>
    );
  };

  return (
    <Scroll testID="list-fallback-view" class="min-h-0 flex-1 bg-surface font-sans">
      <View class="gap-4 p-4 pb-20">
        <View class="gap-1">
          <Text class="text-(length:--text-heading) font-semibold text-ink">
            清单视图
          </Text>
        </View>

        <View
          testID="list-pending-l2"
          class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3.5"
        >
          <Text class="text-(length:--text-label) font-semibold text-ink-faint">
            {detailMode()
              ? `待拍板 L2 事项（${openL2Cards().length}）`
              : `等你拿主意的事项（${openL2Cards().length}）`}
          </Text>
          {openL2Cards().length === 0 ? (
            <View class="rounded-(--radius-sm) bg-surface-raised px-3 py-2">
              <Text class="text-(length:--text-label) text-positive">
                {detailMode() ? "当前无待拍板 L2 决策卡。" : "当前没有等你拿主意的事项。"}
              </Text>
            </View>
          ) : (
            <View class="gap-1.5">
              {openL2Cards().map((card) => (
                <View class="flex-row flex-wrap items-center justify-between gap-2 rounded-(--radius-sm) bg-surface-raised px-3 py-2">
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="text-(length:--text-label) font-semibold text-ink">
                      {card.title}
                    </Text>
                    <Text class="text-(length:--text-label) text-ink-faint">
                      {card.action}
                    </Text>
                  </View>
                  <Button
                    testID={`list-jump-l2-${card.id}`}
                    onPress={() => props.onJumpL2(card.id)}
                    class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-warn bg-surface-raised px-3 py-1 hover:bg-surface-hover ${FOCUS_RING}`}
                  >
                    <Text class="text-(length:--text-label) font-semibold text-warn">
                      去拍板
                    </Text>
                  </Button>
                </View>
              ))}
            </View>
          )}
        </View>

        <View
          testID="list-fallback-table"
          class={
            isNarrow()
              ? "gap-2.5"
              : "overflow-hidden rounded-(--radius-md) border border-edge bg-surface-raised"
          }
        >
          {isNarrow() ? null : (
            <View
              testID="list-fallback-header"
              class="flex-row items-center gap-2 border-b border-edge bg-surface px-3 py-2"
            >
              <Text class="min-w-0 flex-[1.3] text-(length:--text-label) font-semibold text-ink-faint">事项</Text>
              <Text class="min-w-0 flex-[0.9] text-(length:--text-label) font-semibold text-ink-faint">所在位置</Text>
              <Text class="min-w-0 flex-[0.6] text-(length:--text-label) font-semibold text-ink-faint">分工</Text>
              <Text class="min-w-0 flex-[0.9] text-(length:--text-label) font-semibold text-ink-faint">状态</Text>
              {detailMode() ? (
                <>
                  <Text class="min-w-0 flex-[1] text-(length:--text-label) font-semibold text-ink-faint">底层地址</Text>
                  <Text class="min-w-0 flex-[0.9] text-(length:--text-label) font-semibold text-ink-faint">分支</Text>
                </>
              ) : null}
              <Text class="min-w-0 flex-[0.7] text-(length:--text-label) font-semibold text-ink-faint">真实已耗时</Text>
              <Text class="min-w-0 flex-[1.5] text-(length:--text-label) font-semibold text-ink-faint">操作</Text>
            </View>
          )}

          {props.clusters.length === 0 ? (
            <View testID="list-empty-state" class="gap-2 bg-surface px-3 py-6">
              <Text class="text-(length:--text-copy) font-semibold text-ink">还没有项目</Text>
              <Text class="text-(length:--text-label) text-ink-faint">
                {props.onCreateProject !== undefined
                  ? "从第一个项目开始，把目标和团队放在一起。"
                  : "点击顶部「+ 新建项目」开始。"}
              </Text>
              {props.onCreateProject !== undefined ? (
                <Button
                  testID="list-empty-create-project"
                  onPress={() => props.onCreateProject?.()}
                  class={`min-h-8 self-start items-center justify-center rounded-(--radius-sm) bg-accent px-3 py-1 hover:bg-surface-hover ${FOCUS_RING}`}
                >
                  <Text class="text-(length:--text-label) font-semibold text-primary-ink">+ 新建项目</Text>
                </Button>
              ) : null}
            </View>
          ) : (
            <View class={isNarrow() ? "gap-2.5" : ""}>
              {rows().every((row) => row.node === null) ? (
                <View testID="list-empty-state" class="gap-2 bg-surface px-3 py-4">
                  <Text class="text-(length:--text-label) text-ink-faint">
                    {props.onReturnCanvas !== undefined
                      ? "项目里还没有进行中的事项，回到画布安排分工后再来看。"
                      : "项目里还没有进行中的事项，稍后再来看。"}
                  </Text>
                  {props.onReturnCanvas !== undefined ? (
                    <Button
                      testID="list-empty-return-canvas"
                      onPress={() => props.onReturnCanvas?.()}
                      class={`min-h-8 self-start items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface px-3 py-1 hover:bg-surface-hover ${FOCUS_RING}`}
                    >
                      <Text class="text-(length:--text-label) font-semibold text-accent">返回项目画布</Text>
                    </Button>
                  ) : null}
                </View>
              ) : null}
              {rows().map((row) => renderRow(row))}
            </View>
          )}
        </View>

        <Text class="text-(length:--text-label) text-ink-faint">
          {`共 ${props.clusters.length} 个项目 · ${rows().length} 条事项`}
        </Text>
      </View>
    </Scroll>
  );
}
