import { Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import type {
  CanvasNodeStatus,
  FactoryClusterItem,
  L2DecisionCardItem,
} from "../console-state-v3";

export interface ListFallbackViewProps {
  readonly clusters: readonly FactoryClusterItem[];
  readonly pendingL2Cards: readonly L2DecisionCardItem[];
  readonly onInspectNode: (nodeId: string, mode: "brief" | "mind") => void;
  readonly onTakeover: (address: string, factoryId: string, nodeId: string) => void;
  readonly onJumpL2: (cardId: string) => void;
}

const FOCUS_RING = "focus-visible:ring-2 focus-visible:ring-focus";
const ROW_BUTTON = `min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface px-2.5 py-1 ${FOCUS_RING}`;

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
      <Text accessibilityElementsHidden class="text-(length:--text-label)">
        {STATUS_SYMBOL[props.status]}
      </Text>
      <Text class="text-(length:--text-label) font-semibold">{props.label}</Text>
    </View>
  );
}

/**
 * Pure-text accessible table with full parity to `CanvasStage`.
 * Ensures every decision card, node brief, Mind view, and Herdr takeover stays
 * reachable without requiring spatial canvas interaction.
 */
export function ListFallbackView(props: ListFallbackViewProps) {
  const openL2Cards = () =>
    props.pendingL2Cards.filter((card) => card.resolvedOptionId === null);
  const totalRows = () =>
    props.clusters.reduce(
      (sum, cluster) =>
        sum +
        cluster.lanes.reduce(
          (laneSum, lane) => laneSum + 1 + lane.workers.length,
          0,
        ),
      0,
    );

  return (
    <Scroll testID="list-fallback-view" class="min-h-0 flex-1 bg-surface font-sans">
      <View class="gap-4 p-5 pb-20">
        <View class="gap-1">
          <Text class="text-(length:--text-heading) font-semibold text-ink">
            清单兜底视图（与画布完全对等）
          </Text>
          <Text class="text-(length:--text-label) text-ink-faint">
            纯文本可访问表格：确保画布绝不是抵达决策、简报或接管终端的唯一路径。
          </Text>
        </View>

        <View
          testID="list-pending-l2"
          class="gap-2 rounded-(--radius-md) border border-edge bg-surface-raised p-3.5"
        >
          <Text class="text-(length:--text-label) font-semibold text-ink-faint">
            {`待拍板 L2 事项（${openL2Cards().length}）`}
          </Text>
          {openL2Cards().length === 0 ? (
            <View class="rounded-(--radius-sm) border border-positive bg-surface px-3 py-2">
              <Text class="text-(length:--text-label) text-positive">
                当前无待拍板 L2 决策卡。
              </Text>
            </View>
          ) : (
            <View class="gap-2">
              {openL2Cards().map((card) => (
                <View
                  class="flex-row flex-wrap items-center justify-between gap-2 rounded-(--radius-sm) border border-edge bg-surface px-3 py-2"
                >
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
                    class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-warn bg-surface-raised px-3 py-1 ${FOCUS_RING}`}
                  >
                    <Text class="text-(length:--text-label) font-semibold text-warn">
                      直达拍板卡
                    </Text>
                  </Button>
                </View>
              ))}
            </View>
          )}
        </View>

        <View
          testID="list-fallback-table"
          class="overflow-hidden rounded-(--radius-md) border border-edge bg-surface-raised"
        >
          <View class="flex-row items-center gap-2 border-b border-edge bg-surface px-3 py-2">
            <View style={{ flexGrow: 2, flexBasis: 140, minWidth: 100 }}>
              <Text class="text-(length:--text-label) font-semibold text-ink-faint">
                项目 / Mind
              </Text>
            </View>
            <View style={{ flexGrow: 2, flexBasis: 150, minWidth: 110 }}>
              <Text class="text-(length:--text-label) font-semibold text-ink-faint">
                节点 / worktree
              </Text>
            </View>
            <View style={{ flexGrow: 1, flexBasis: 100, minWidth: 80 }}>
              <Text class="text-(length:--text-label) font-semibold text-ink-faint">
                驱动引擎
              </Text>
            </View>
            <View style={{ flexGrow: 1, flexBasis: 88, minWidth: 72 }}>
              <Text class="text-(length:--text-label) font-semibold text-ink-faint">
                状态
              </Text>
            </View>
            <View style={{ flexGrow: 0.7, flexBasis: 68, minWidth: 56 }}>
              <Text class="text-(length:--text-label) font-semibold text-ink-faint">
                已耗时
              </Text>
            </View>
            <View style={{ flexGrow: 2, flexBasis: 190, minWidth: 150 }}>
              <Text class="text-(length:--text-label) font-semibold text-ink-faint">
                操作
              </Text>
            </View>
          </View>

          {props.clusters.length === 0 ? (
            <View class="px-3 py-6">
              <Text class="text-(length:--text-label) text-ink-faint">
                暂无工厂或运行节点。
              </Text>
            </View>
          ) : (
            <View>
              {props.clusters.map((cluster) => {
                const pendingCand = cluster.mind.candidates.filter(
                  (item) => item.status === "pending",
                ).length;

                if (cluster.lanes.length === 0) {
                  return (
                    <View
                      testID={`list-row-factory-${cluster.id}`}
                      class="flex-row flex-wrap items-center gap-2 border-b border-edge px-3 py-2.5"
                    >
                      <View style={{ flexGrow: 2, flexBasis: 140, minWidth: 100 }} class="gap-0.5">
                        <Text class="text-(length:--text-label) font-semibold text-ink">
                          {cluster.name}
                        </Text>
                        <Text class="text-(length:--text-label) text-ink-faint">
                          {`Mind rev ${cluster.mind.rev} · ${pendingCand} 待归并`}
                        </Text>
                      </View>
                      <View style={{ flexGrow: 2, flexBasis: 150, minWidth: 110 }}>
                        <Text class="text-(length:--text-label) text-ink-faint">
                          暂无活跃节点
                        </Text>
                      </View>
                      <View style={{ flexGrow: 1, flexBasis: 100, minWidth: 80 }}>
                        <Text class="text-(length:--text-label) text-ink-faint">—</Text>
                      </View>
                      <View style={{ flexGrow: 1, flexBasis: 88, minWidth: 72 }}>
                        <StatusChip status={cluster.status} label={cluster.statusText} />
                      </View>
                      <View style={{ flexGrow: 0.7, flexBasis: 68, minWidth: 56 }}>
                        <Text class="text-(length:--text-label) text-ink-faint">—</Text>
                      </View>
                      <View
                        style={{ flexGrow: 2, flexBasis: 190, minWidth: 150 }}
                        class="flex-row flex-wrap items-center gap-1.5"
                      >
                        <Button
                          testID={`list-mind-factory-${cluster.id}`}
                          onPress={() => props.onInspectNode(cluster.mind.id, "mind")}
                          class={ROW_BUTTON}
                        >
                          <Text class="text-(length:--text-label) font-semibold text-accent">
                            心智
                          </Text>
                        </Button>
                      </View>
                    </View>
                  );
                }

                return cluster.lanes.map((lane) => (
                  <View>
                    <View
                      testID={`list-row-${lane.orche.id}`}
                      class="flex-row flex-wrap items-center gap-2 border-b border-edge px-3 py-2.5"
                    >
                      <View style={{ flexGrow: 2, flexBasis: 140, minWidth: 100 }} class="gap-0.5">
                        <Text class="text-(length:--text-label) font-semibold text-ink">
                          {cluster.name}
                        </Text>
                        <Text class="text-(length:--text-label) text-ink-faint">
                          {`Mind rev ${cluster.mind.rev} · ${pendingCand} 待归并`}
                        </Text>
                      </View>
                      <View style={{ flexGrow: 2, flexBasis: 150, minWidth: 110 }} class="gap-0.5">
                        <Text class="text-(length:--text-label) font-semibold text-ink">
                          {`${lane.orche.title} (${lane.orche.addr})`}
                        </Text>
                        <Text class="text-(length:--text-label) text-ink-faint">
                          {`${lane.orche.roleLabel} · ${lane.orche.worktree}`}
                        </Text>
                      </View>
                      <View style={{ flexGrow: 1, flexBasis: 100, minWidth: 80 }}>
                        <Text class="text-(length:--text-label) text-ink-dim">
                          {lane.orche.harness}
                        </Text>
                      </View>
                      <View style={{ flexGrow: 1, flexBasis: 88, minWidth: 72 }}>
                        <StatusChip status={lane.orche.status} label={lane.orche.statusText} />
                      </View>
                      <View style={{ flexGrow: 0.7, flexBasis: 68, minWidth: 56 }}>
                        <Text class="text-(length:--text-label) text-ink-dim">
                          {lane.orche.elapsed}
                        </Text>
                      </View>
                      <View
                        style={{ flexGrow: 2, flexBasis: 190, minWidth: 150 }}
                        class="flex-row flex-wrap items-center gap-1.5"
                      >
                        <Button
                          testID={`list-inspect-${lane.orche.id}`}
                          onPress={() => props.onInspectNode(lane.orche.id, "brief")}
                          class={ROW_BUTTON}
                        >
                          <Text class="text-(length:--text-label) text-ink-dim">简报</Text>
                        </Button>
                        <Button
                          testID={`list-takeover-${lane.orche.id}`}
                          onPress={() =>
                            props.onTakeover(lane.orche.addr, cluster.id, lane.orche.id)
                          }
                          class={ROW_BUTTON}
                        >
                          <Text class="text-(length:--text-label) text-ink-dim">Herdr 接管</Text>
                        </Button>
                        <Button
                          testID={`list-mind-${lane.orche.id}`}
                          onPress={() => props.onInspectNode(cluster.mind.id, "mind")}
                          class={ROW_BUTTON}
                        >
                          <Text class="text-(length:--text-label) text-accent">心智</Text>
                        </Button>
                      </View>
                    </View>

                    {lane.workers.map((worker) => (
                      <View
                        testID={`list-row-${worker.id}`}
                        class="flex-row flex-wrap items-center gap-2 border-b border-edge bg-surface px-3 py-2"
                      >
                        <View style={{ flexGrow: 2, flexBasis: 140, minWidth: 100 }} class="pl-3">
                          <Text class="text-(length:--text-label) text-ink-faint">
                            {`└ ${worker.roleLabel}`}
                          </Text>
                        </View>
                        <View style={{ flexGrow: 2, flexBasis: 150, minWidth: 110 }}>
                          <Text class="text-(length:--text-label) text-ink-dim">
                            {`${worker.title} (${worker.addr})`}
                          </Text>
                        </View>
                        <View
                          style={{ flexGrow: 1, flexBasis: 100, minWidth: 80 }}
                          class="flex-row flex-wrap items-center gap-1"
                        >
                          <Text class="text-(length:--text-label) text-ink-dim">
                            {worker.harness}
                          </Text>
                          {worker.hetero ? (
                            <View class="rounded-(--radius-full) border border-accent bg-bubble px-1.5 py-0.5">
                              <Text class="text-(length:--text-label) font-semibold text-accent">
                                跨引擎
                              </Text>
                            </View>
                          ) : null}
                        </View>
                        <View style={{ flexGrow: 1, flexBasis: 88, minWidth: 72 }}>
                          <StatusChip status={worker.status} label={worker.statusText} />
                        </View>
                        <View style={{ flexGrow: 0.7, flexBasis: 68, minWidth: 56 }}>
                          <Text class="text-(length:--text-label) text-ink-dim">
                            {worker.elapsed}
                          </Text>
                        </View>
                        <View
                          style={{ flexGrow: 2, flexBasis: 190, minWidth: 150 }}
                          class="flex-row flex-wrap items-center gap-1.5"
                        >
                          <Button
                            testID={`list-inspect-${worker.id}`}
                            onPress={() => props.onInspectNode(worker.id, "brief")}
                            class={ROW_BUTTON}
                          >
                            <Text class="text-(length:--text-label) text-ink-dim">简报</Text>
                          </Button>
                          <Button
                            testID={`list-takeover-${worker.id}`}
                            onPress={() =>
                              props.onTakeover(worker.addr, cluster.id, worker.id)
                            }
                            class={ROW_BUTTON}
                          >
                            <Text class="text-(length:--text-label) text-ink-dim">Herdr 接管</Text>
                          </Button>
                          <Button
                            testID={`list-mind-${worker.id}`}
                            onPress={() => props.onInspectNode(cluster.mind.id, "mind")}
                            class={ROW_BUTTON}
                          >
                            <Text class="text-(length:--text-label) text-accent">心智</Text>
                          </Button>
                        </View>
                      </View>
                    ))}
                  </View>
                ));
              })}
            </View>
          )}
        </View>

        <Text class="text-(length:--text-label) text-ink-faint">
          {`共 ${props.clusters.length} 个工厂 · ${totalRows()} 个可见节点`}
        </Text>
      </View>
    </Scroll>
  );
}
