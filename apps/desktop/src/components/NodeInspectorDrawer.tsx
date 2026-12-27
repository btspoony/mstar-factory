import { Scroll, Text, View, effect, keymap, signal } from "nsh";
import { Button } from "nsh/base";
import type {
  MindcoreAdoptPreview,
  MindcoreCandidateItem,
  MindcoreNodeSnapshot,
} from "../console-state-ports";
import type {
  CanvasNodeItem,
  CanvasNodeStatus,
  L2DecisionCardItem,
} from "../console-state-v3";
import { L2DecisionCard } from "./L2DecisionCard";
import { MemoryPanel, type MemoryPanelProps } from "./MemoryPanel";
import { bossRoleLabel, bossStatusLabel, stripMstarIntentBlock } from "../console-state-copy";
import { formatSceneElapsed } from "../console-state-scene";

interface NodeInspectorDrawerProps {
  readonly open: boolean;
  readonly mode: "brief" | "mind";
  readonly node: CanvasNodeItem | null;
  readonly mind: MindcoreNodeSnapshot | null;
  readonly l2Card: L2DecisionCardItem | null;
  readonly actionNotice?: string | null;
  readonly memoryPanelProps?: MemoryPanelProps;
  readonly escapeDisabled?: boolean;
  readonly onChangeMode: (mode: "brief" | "mind") => void;
  readonly onClose: () => void;
  readonly onOpenMStarView: (node: CanvasNodeItem) => void;
  readonly onTakeoverHerdr: (node: CanvasNodeItem) => void;
  readonly onSelectL2Option: (cardId: string, optionId: string) => void;
  readonly onConfirmL2: (cardId: string) => void;
  readonly onReviewCandidate: (
    factoryId: string,
    candidateId: string,
    action: "promote" | "drop",
  ) => void;
  readonly onAbsorbAll: (factoryId: string) => void;
  readonly detailMode?: boolean;
  readonly takingOver?: boolean;
  readonly onHandBack?: (node: CanvasNodeItem) => void;
  readonly onConfirmFocus?: () => void;
  readonly adoptPreview?: MindcoreAdoptPreview | null;
  readonly adoptSourceFactoryIds?: readonly string[];
  readonly onAdoptPreview?: (sourceFactoryId: string) => void;
  readonly onAdopt?: (
    item: { readonly recordId?: string; readonly entryId?: string },
  ) => void;
}

const focusRing = "focus-visible:ring-2 focus-visible:ring-focus";

const STATUS_SYMBOL: Readonly<Record<CanvasNodeStatus, string>> = {
  running: "●",
  attention: "▲",
  blocked: "■",
  done: "✓",
};

const STATUS_PILL_WRAP: Readonly<Record<CanvasNodeStatus, string>> = {
  running: "border-accent bg-bubble",
  attention: "border-warn bg-surface",
  blocked: "border-danger bg-surface",
  done: "border-positive bg-surface",
};

const STATUS_PILL_TEXT: Readonly<Record<CanvasNodeStatus, string>> = {
  running: "text-accent",
  attention: "text-warn",
  blocked: "text-danger",
  done: "text-positive",
};

const PERMISSION_ROWS: readonly {
  readonly name: string;
  readonly grant: string;
  readonly isHubOnly: boolean;
}[] = [
  { name: "recall", grant: "✓ 并发读", isHubOnly: false },
  { name: "knowledge_read", grant: "✓ 并发读", isHubOnly: false },
  { name: "capture", grant: "✓ 候选写", isHubOnly: false },
  { name: "knowledge_write", grant: "仅 Hub 串行", isHubOnly: true },
];

function KvRow(props: { readonly label: string; readonly value: string }) {
  return (
    <View class="flex-row items-start gap-2">
      <Text class="w-20 shrink-0 text-(length:--text-label) text-ink-faint">
        {props.label}
      </Text>
      <Text class="min-w-0 flex-1 text-(length:--text-label) text-ink">
        {props.value}
      </Text>
    </View>
  );
}

function candidateBadgeLabel(status: MindcoreCandidateItem["status"], detailMode: boolean): string {
  if (detailMode) {
    if (status === "pending") return "待归并";
    if (status === "promoted") return "已 promote";
    return "已 drop";
  }
  if (status === "pending") return "等你点头";
  if (status === "promoted") return "已记住";
  return "暂不记录";
}

function candidateBadgeClasses(status: MindcoreCandidateItem["status"]): {
  readonly wrap: string;
  readonly text: string;
} {
  if (status === "pending") {
    return { wrap: "border-warn bg-surface", text: "text-warn" };
  }
  if (status === "promoted") {
    return { wrap: "border-positive bg-surface", text: "text-positive" };
  }
  return { wrap: "border-edge bg-surface", text: "text-ink-faint" };
}

/**
 * Minimal 5-element Node Brief Drawer paired with the Mindcore candidate review
 * drawer. Reuses `L2DecisionCard` with zero preselection and syncs directly with
 * the Hub Assistant decision stream.
 */
export function NodeInspectorDrawer(props: NodeInspectorDrawerProps) {
  const expandedNodeId = signal<string | null>(null);
  const closedInDetailNodeId = signal<string | null>(null);
  const detailMode = () => props.detailMode === true;
  const isTechExpanded = (nodeId: string) =>
    closedInDetailNodeId() !== nodeId && (detailMode() || expandedNodeId() === nodeId);
  const isTakingOverNode = (node: CanvasNodeItem) =>
    props.takingOver === true ||
    (node as CanvasNodeItem & { readonly takingOver?: boolean }).takingOver === true;
  const nodeRoleText = (node: CanvasNodeItem) => {
    const label = bossRoleLabel(node.roleLabel, detailMode());
    if (!detailMode() && node.kind === "orche" && (node.roleLabel === "调度" || node.roleLabel === "orche")) {
      return bossRoleLabel("orche", false);
    }
    return label;
  };
  const toggleTech = (nodeId: string) => {
    if (isTechExpanded(nodeId)) {
      expandedNodeId.set(null);
      closedInDetailNodeId.set(nodeId);
    } else {
      closedInDetailNodeId.set(null);
      expandedNodeId.set(nodeId);
    }
  };

  const clockNowMs = signal(Date.now());
  effect(() => {
    if (!props.open || isMemoryMode() || props.node?.createdMs == null) return;
    const timer = setInterval(() => clockNowMs.set(Date.now()), 1000);
    return () => clearInterval(timer);
  });
  const nodeElapsed = (node: CanvasNodeItem): string => {
    if (node.createdMs == null) return node.elapsed;
    clockNowMs();
    return formatSceneElapsed(node.createdMs, Date.now());
  };

  const isMemoryMode = () => props.memoryPanelProps !== undefined;

  const isVisible = () =>
    props.open && (isMemoryMode() || props.node !== null || props.mind !== null);

  const showMind = () =>
    !isMemoryMode() && props.mind !== null && (props.mode === "mind" || props.node === null);

  const pendingCount = () => {
    const mind = props.mind;
    if (mind === null) return 0;
    return mind.candidates.filter((item) => item.status === "pending").length;
  };

  effect(() => {
    if (!isVisible() || props.escapeDisabled) return;
    return keymap.bind("escape", () => props.onClose());
  });

  const headerTitle = () => {
    if (isMemoryMode()) {
      return "项目偏好与经验";
    }
    if (showMind() && props.mind !== null) {
      return detailMode() ? props.mind.label : "项目偏好与经验";
    }
    if (props.node !== null) {
      return `${nodeRoleText(props.node)} · ${props.node.title}`;
    }
    return "";
  };

  const headerSub = () => {
    if (isMemoryMode() && props.memoryPanelProps !== undefined) {
      return props.memoryPanelProps.scopes.find((scope) => scope.id === props.memoryPanelProps?.scopeId)?.label ?? "";
    }
    if (showMind() && props.mind !== null) {
      return detailMode()
        ? `Mindcore 0.2.0 · rev ${props.mind.rev} · ${pendingCount()} 条 capture 待归并`
        : `已记住 ${props.mind.cognitionCount} 条偏好 · ${pendingCount()} 条新经验等你点头`;
    }
    if (props.node !== null) {
      return detailMode()
        ? `${props.node.harness} · ${props.node.worktree} · ${props.node.addr} · 已运行 ${nodeElapsed(props.node)}`
        : `${nodeRoleText(props.node)} · 已耗时 ${nodeElapsed(props.node)}`;
    }
    return "";
  };

  const renderBriefBody = (node: CanvasNodeItem) => {
    const isBlocked = () => node.status === "blocked";
    const filesText = () =>
      node.files.length > 0 ? node.files.join(", ") : "无";
    const snippetText = () =>
      node.snippet.length > 0 ? node.snippet : "[无输出]";
    const diffText = () =>
      node.diff.length > 0 ? node.diff : "（无改动）";

    return (
      <View class="gap-3">
        {isTakingOverNode(node) ? (
          <View
            testID="taking-over-banner"
            class="gap-2 rounded-(--radius-md) border border-accent bg-bubble p-3"
          >
            <Text class="text-(length:--text-label) font-semibold text-accent">
              你正在亲自处理，自动推进已暂停
            </Text>
            <Button
              testID="taking-over-hand-back"
              onPress={() => {
                if (props.onHandBack) props.onHandBack(node);
                else props.onTakeoverHerdr(node);
              }}
              class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-accent bg-surface px-3 py-1 ${focusRing}`}
            >
              <Text class="text-(length:--text-label) font-semibold text-accent">
                交还给团队
              </Text>
            </Button>
          </View>
        ) : null}

        {/* 1. Identity & status */}
        <View
          testID="brief-identity"
          class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3"
        >
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-(length:--text-label) font-semibold text-ink-dim">
              当前状态
            </Text>
            <View
              class={`rounded-(--radius-full) border px-2 py-0.5 ${STATUS_PILL_WRAP[node.status]}`}
            >
              <Text
                class={`text-(length:--text-label) font-semibold ${STATUS_PILL_TEXT[node.status]}`}
              >
                {isTakingOverNode(node)
                  ? "⏸ 你正在亲自处理"
                  : `${STATUS_SYMBOL[node.status]} ${bossStatusLabel(node.status, detailMode())}`}
              </Text>
            </View>
          </View>
          <View class="gap-1.5">
            <KvRow label="分工" value={`${nodeRoleText(node)}（${node.title}）`} />
            {detailMode() ? (
              <>
                <KvRow label="驱动引擎" value={`${node.harness} · ${node.model}`} />
                <KvRow label="分支 / worktree" value={node.worktree} />
              </>
            ) : null}
            <KvRow label="已耗时" value={nodeElapsed(node)} />
          </View>
        </View>

        {/* 2. Core conclusion / current blocker */}
        <View
          testID="brief-conclusion"
          class={`gap-1.5 rounded-(--radius-md) border bg-surface p-3 ${
            isBlocked() ? "border-danger" : "border-edge"
          }`}
        >
          <Text
            class={`text-(length:--text-label) font-semibold ${
              isBlocked() ? "text-danger" : "text-ink-dim"
            }`}
          >
            {isBlocked() ? "当前阻塞" : "核心结论"}
          </Text>
          <Text class="text-(length:--text-copy) leading-[22px] text-ink">
            {stripMstarIntentBlock(node.brief)}
          </Text>
        </View>

        {/* 3. Inline L2 decision card */}
        {props.l2Card !== null ? (
          <View testID="brief-inline-l2">
            <L2DecisionCard
              card={props.l2Card}
              compact
              detailMode={detailMode()}
              onSelectOption={props.onSelectL2Option}
              onConfirm={props.onConfirmL2}
              onConfirmFocus={props.onConfirmFocus}
            />
          </View>
        ) : null}

        {/* 4. 3 clear exit buttons */}
        <View
          testID="brief-exits"
          class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3"
        >
          <Text class="text-(length:--text-label) font-semibold text-ink-dim">
            快捷出口
          </Text>
          <Button
            testID="brief-open-mstar-view"
            disabled={!node.hasMStarView}
            onPress={() => props.onOpenMStarView(node)}
            class={`min-h-9 w-full items-center justify-center rounded-(--radius-sm) bg-accent px-3 py-1.5 disabled:opacity-40 ${focusRing}`}
          >
            <Text class="text-(length:--text-label) font-semibold text-primary-ink">
              {detailMode() ? "打开在线预览 · MStar View" : "打开在线预览"}
            </Text>
          </Button>
          {!node.hasMStarView ? (
            <Text
              testID="brief-mstar-unavailable"
              class="text-(length:--text-label) text-ink-faint"
            >
              当前节点暂无在线预览，暂时无法打开。
            </Text>
          ) : null}
          <View class="flex-row items-center gap-2">
            <Button
              testID="brief-takeover-herdr"
              onPress={() => {
                if (isTakingOverNode(node)) {
                  if (props.onHandBack) props.onHandBack(node);
                  else props.onTakeoverHerdr(node);
                } else {
                  props.onTakeoverHerdr(node);
                }
              }}
              class={`min-h-9 flex-1 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-2.5 py-1.5 ${focusRing}`}
            >
              <Text class="text-(length:--text-label) font-semibold text-ink">
                {isTakingOverNode(node)
                  ? "交还给团队"
                  : detailMode()
                    ? "我来亲自接手 · Herdr"
                    : "我来亲自接手"}
              </Text>
            </Button>
            <Button
              testID="brief-jump-mind"
              disabled={props.mind === null}
              onPress={() => props.onChangeMode("mind")}
              class={`min-h-9 flex-1 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-2.5 py-1.5 disabled:opacity-40 ${focusRing}`}
            >
              <Text class="text-(length:--text-label) font-semibold text-ink">
                查看项目记住的偏好
              </Text>
            </Button>
          </View>
        </View>

        {/* 5. Default-collapsed technical details */}
        <View class="rounded-(--radius-md) border border-edge bg-surface">
          <Button
            testID="brief-tech-toggle"
            accessibilityState={{ expanded: isTechExpanded(node.id) }}
            onPress={() => toggleTech(node.id)}
            class={`min-h-9 w-full flex-row items-center justify-between gap-2 rounded-(--radius-md) px-3 py-2 text-left ${focusRing}`}
          >
            <Text class="min-w-0 flex-1 text-(length:--text-label) font-semibold text-ink-dim">
              {detailMode()
                ? "展开技术细节（变更文件 / 终端尾行 / hc 地址）"
                : "展开技术细节"}
            </Text>
            <Text class="shrink-0 text-(length:--text-label) text-ink-faint">
              {isTechExpanded(node.id) ? "▲" : "▼"}
            </Text>
          </Button>

          {isTechExpanded(node.id) ? (
            <View
              testID="brief-tech-body"
              class="gap-2 border-t border-edge px-3 py-2.5"
            >
              <View class="gap-1.5">
                <KvRow label="hc 地址" value={node.addr} />
                <KvRow label="变更文件" value={filesText()} />
              </View>

              <View class="gap-1">
                <Text class="text-(length:--text-label) font-semibold text-ink-faint">
                  终端尾行（有界）
                </Text>
                <View class="rounded-(--radius-sm) border border-edge bg-surface-raised p-2">
                  <Text class="text-(length:--text-label) text-ink-dim">
                    {snippetText()}
                  </Text>
                </View>
              </View>

              <View class="gap-1">
                <Text class="text-(length:--text-label) font-semibold text-ink-faint">
                  git status / diff 摘要
                </Text>
                <View class="rounded-(--radius-sm) border border-edge bg-surface-raised p-2">
                  <Text class="text-(length:--text-label) text-ink-dim">
                    {diffText()}
                  </Text>
                </View>
              </View>
            </View>
          ) : null}
        </View>
      </View>
    );
  };

  const renderMindBody = (mind: MindcoreNodeSnapshot) => (
    <View class="gap-3">
      {!detailMode() ? (
        <View class="gap-1.5 rounded-(--radius-md) border border-edge bg-surface p-3">
          <Text class="text-(length:--text-label) font-semibold text-ink-dim">项目偏好与经验</Text>
          <Text class="text-(length:--text-label) text-ink-dim">
            团队在工作中总结的新经验会先放在这里等你点头，记住后的偏好会同步到团队，也可以同步用到其他项目。
          </Text>
        </View>
      ) : null}

      {/* Multi-process access summary */}
      {detailMode() ? (
      <View class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="min-w-0 flex-1 text-(length:--text-label) font-semibold text-ink-dim">
            跨平台多进程接入（零 Unix Socket · 零 daemon）
          </Text>
          <View
            testID="mind-live-badge"
            class={`shrink-0 rounded-(--radius-full) border px-2 py-0.5 ${
              mind.liveConnected
                ? "border-positive bg-surface-raised"
                : "border-warn bg-surface-raised"
            }`}
          >
            <Text
              class={`text-(length:--text-label) font-semibold ${
                mind.liveConnected ? "text-positive" : "text-warn"
              }`}
            >
              {mind.liveConnected
                ? mind.rev === 0 && mind.cognitionCount === 0 && mind.candidates.length === 0
                  ? "已检测到句柄 · 快照同步待接入"
                  : "● 已连接实时句柄"
                : "○ 待连接"}
            </Text>
          </View>
        </View>
        <View class="gap-1.5">
          <KvRow label="Hub 主进程" value="mindcore-nshm（进程内直连）" />
          <KvRow label="并发访问" value="mindcore-mcp (stdio) / mindcore-cli" />
          <KvRow label="覆盖平台" value="macOS / Linux / Windows" />
        </View>
      </View>
      ) : null}

      {/* Minimal permission matrix */}
      {detailMode() ? (
      <View class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3">
        <Text class="text-(length:--text-label) font-semibold text-ink-dim">
          权限矩阵（最小授权隔离）
        </Text>
        <View class="gap-1.5">
          {PERMISSION_ROWS.map((row) => (
            <View class="flex-row items-center justify-between rounded-(--radius-sm) border border-edge bg-surface-raised px-2.5 py-1.5">
              <Text class="text-(length:--text-label) font-semibold text-ink">
                {row.name}
              </Text>
              <Text
                class={`text-(length:--text-label) font-semibold ${
                  row.isHubOnly ? "text-accent" : "text-positive"
                }`}
              >
                {row.grant}
              </Text>
            </View>
          ))}
        </View>
      </View>
      ) : null}

      {/* Active Cognition notes */}
      <View class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3">
        <Text class="text-(length:--text-label) font-semibold text-ink-dim">
          {detailMode()
            ? `生效 Cognition 判断（${mind.cognitionCount} 条）`
            : `已记住的偏好与判断（${mind.cognitionCount} 条）`}
        </Text>
        {mind.cognitionNotes.length === 0 ? (
          <Text class="text-(length:--text-label) text-ink-faint">
            {detailMode() ? "当前暂无生效 Cognition 判断。" : "还没有记住的偏好。"}
          </Text>
        ) : (
          <View class="gap-1.5">
            {mind.cognitionNotes.map((note) => (
              <View class="rounded-(--radius-sm) border border-edge bg-surface-raised px-2.5 py-2">
                <Text class="text-(length:--text-label) text-ink">{note}</Text>
              </View>
            ))}
          </View>
        )}
      </View>

      {/* Pending capture candidate queue */}
      <View
        testID="mind-candidates"
        class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3"
      >
        <Text class="text-(length:--text-label) font-semibold text-ink-dim">
          {detailMode()
            ? `待归并候选队列（${pendingCount()} 条待归并）`
            : `新经验等你点头（${pendingCount()} 条待确认）`}
        </Text>
        {mind.candidates.length === 0 ? (
          <View class="rounded-(--radius-sm) border border-positive bg-surface-raised px-2.5 py-2">
            <Text class="text-(length:--text-label) text-positive">
              {detailMode() ? "当前无待归并 capture 候选。" : "当前没有等你点头的新经验。"}
            </Text>
          </View>
        ) : (
          <View class="gap-2">
            {mind.candidates.map((cand) => {
              const badge = candidateBadgeClasses(cand.status);
              return (
                <View
                  testID={`cand-row-${cand.id}`}
                  class="gap-1.5 rounded-(--radius-sm) border border-edge bg-surface-raised p-2.5"
                >
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="min-w-0 flex-1 text-(length:--text-label) font-semibold text-ink-dim">
                      {cand.principal}
                    </Text>
                    <View
                      class={`shrink-0 rounded-(--radius-full) border px-2 py-0.5 ${badge.wrap}`}
                    >
                      <Text
                        class={`text-(length:--text-label) font-semibold ${badge.text}`}
                      >
                        {candidateBadgeLabel(cand.status, detailMode())}
                      </Text>
                    </View>
                  </View>
                  <Text class="text-(length:--text-label) text-ink">
                    {stripMstarIntentBlock(cand.text)}
                  </Text>
                  {detailMode() ? (
                    <Text class="text-(length:--text-label) text-ink-faint">
                      {`${cand.source} · ${cand.kind}`}
                    </Text>
                  ) : null}
                  {cand.status === "pending" ? (
                    <View class="flex-row items-center gap-2 pt-0.5">
                      <Button
                        testID={`cand-promote-${cand.id}`}
                        onPress={() =>
                          props.onReviewCandidate(
                            mind.factoryId,
                            cand.id,
                            "promote",
                          )
                        }
                        class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-positive bg-surface px-2.5 py-1 ${focusRing}`}
                      >
                        <Text class="text-(length:--text-label) font-semibold text-positive">
                          {detailMode() ? "Hub 串行 promote" : "记住这条"}
                        </Text>
                      </Button>
                      <Button
                        testID={`cand-drop-${cand.id}`}
                        onPress={() =>
                          props.onReviewCandidate(
                            mind.factoryId,
                            cand.id,
                            "drop",
                          )
                        }
                        class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-danger bg-surface px-2.5 py-1 ${focusRing}`}
                      >
                        <Text class="text-(length:--text-label) font-semibold text-danger">
                          {detailMode() ? "drop 丢弃" : "暂不记录"}
                        </Text>
                      </Button>
                    </View>
                  ) : null}
                </View>
              );
            })}
          </View>
        )}
      </View>

      {/* Cross-factory preference sync: read-only preview, explicit per-item adopt */}
      <View
        testID="mind-adopt-section"
        class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3"
      >
        <Text class="text-(length:--text-label) font-semibold text-ink-dim">
          同步用到其他项目
        </Text>
        <Text class="text-(length:--text-label) text-ink-faint">
          先预览其他项目已记住的经验，确认后再逐条采纳到当前项目。
        </Text>
        {(props.adoptSourceFactoryIds ?? []).length === 0 ? (
          <Text class="text-(length:--text-label) text-ink-faint">
            当前暂无其他可同步的项目。
          </Text>
        ) : (
          <View class="flex-row flex-wrap gap-2">
            {(props.adoptSourceFactoryIds ?? []).map((sourceId) => (
              <Button
                testID={`mind-adopt-source-${sourceId}`}
                onPress={() => props.onAdoptPreview?.(sourceId)}
                class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-2.5 py-1 ${focusRing}`}
              >
                <Text class="text-(length:--text-label) font-semibold text-ink">
                  预览 {sourceId} 的经验
                </Text>
              </Button>
            ))}
          </View>
        )}

        {props.adoptPreview != null ? (
          <View testID="mind-adopt-preview-list" class="gap-2 pt-1">
            <Text class="text-(length:--text-label) text-ink-faint">
              只读预览（共 {props.adoptPreview.records.length} 条），不会自动写入。
            </Text>
            {props.adoptPreview.records.map((record) => (
              <View
                testID={`mind-adopt-row-${record.id}`}
                class="gap-1.5 rounded-(--radius-sm) border border-edge bg-surface-raised p-2.5"
              >
                <Text class="text-(length:--text-label) text-ink">{record.text}</Text>
                <Button
                  testID={`mind-adopt-item-${record.id}`}
                  onPress={() =>
                    props.onAdopt?.(
                      record.kind === "record"
                        ? { recordId: record.id }
                        : { entryId: record.id },
                    )
                  }
                  class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-accent bg-surface px-2.5 py-1 ${focusRing}`}
                >
                  <Text class="text-(length:--text-label) font-semibold text-accent">
                    采纳这条到当前项目
                  </Text>
                </Button>
              </View>
            ))}
          </View>
        ) : null}
      </View>
    </View>
  );

  return (
    <>
      {isVisible() ? (
        <View
          testID="node-inspector-drawer"
          role="dialog"
          accessibilityLabel="节点简报与心智检查抽屉"
          class="h-full w-full max-w-[440px] flex-col rounded-(--radius-md) border border-edge-strong bg-surface-raised"
        >
          {/* Drawer header */}
          <View class="gap-2 border-b border-edge bg-surface px-4 py-3">
            <View class="flex-row items-start justify-between gap-2">
              <View class="min-w-0 flex-1 gap-0.5">
                <Text
                  testID="inspector-title"
                  class="text-(length:--text-heading) font-semibold text-ink"
                >
                  {headerTitle()}
                </Text>
                <Text
                  testID="inspector-subtitle"
                  class="text-(length:--text-label) text-ink-faint"
                >
                  {headerSub()}
                </Text>
              </View>
              <Button
                testID="inspector-close"
                accessibilityLabel="关闭抽屉"
                onPress={props.onClose}
                class={`min-h-8 shrink-0 items-center justify-center rounded-(--radius-sm) border border-edge bg-surface-raised px-2.5 py-1 ${focusRing}`}
              >
                <Text class="text-(length:--text-label) text-ink-dim">
                  关闭 ✕
                </Text>
              </Button>
            </View>

            {!isMemoryMode() && props.node !== null && props.mind !== null ? (
              <View
                role="tablist"
                accessibilityLabel="抽屉内容切换"
                class="flex-row items-center gap-1.5"
              >
                <Button
                  testID="inspector-tab-brief"
                  role="tab"
                  accessibilityState={{ selected: !showMind() }}
                  onPress={() => props.onChangeMode("brief")}
                  class={`min-h-8 flex-1 items-center justify-center rounded-(--radius-sm) border px-2.5 py-1 ${focusRing} ${
                    !showMind()
                      ? "border-accent bg-bubble"
                      : "border-edge bg-surface-raised"
                  }`}
                >
                  <Text
                    class={`text-(length:--text-label) font-semibold ${
                      !showMind() ? "text-accent" : "text-ink-dim"
                    }`}
                  >
                    节点简报
                  </Text>
                </Button>
                <Button
                  testID="inspector-tab-mind"
                  role="tab"
                  accessibilityState={{ selected: showMind() }}
                  onPress={() => props.onChangeMode("mind")}
                  class={`min-h-8 flex-1 items-center justify-center rounded-(--radius-sm) border px-2.5 py-1 ${focusRing} ${
                    showMind()
                      ? "border-accent bg-bubble"
                      : "border-edge bg-surface-raised"
                  }`}
                >
                  <Text
                    class={`text-(length:--text-label) font-semibold ${
                      showMind() ? "text-accent" : "text-ink-dim"
                    }`}
                  >
                    {detailMode()
                      ? `项目心智（${pendingCount()} 条候选）`
                      : `偏好与经验（${pendingCount()}）`}
                  </Text>
                </Button>
              </View>
            ) : null}
          </View>

          {/* Optional honest action notice */}
          {!isMemoryMode() && props.actionNotice != null && props.actionNotice.trim().length > 0 ? (
            <View
              testID="inspector-action-notice"
              class="border-b border-edge bg-bubble px-4 py-2"
            >
              <Text class="text-(length:--text-label) text-accent">
                {detailMode()
                  ? props.actionNotice
                  : stripMstarIntentBlock(props.actionNotice)
                      .replace(/Herdr/g, "终端")
                      .replace(/MStar View/g, "在线预览")
                      .replace(/Mindcore/g, "偏好库")}
              </Text>
            </View>
          ) : null}

          {/* Scrollable drawer body: separate conditional trees reset scroll to top on tab switch. */}
          {props.memoryPanelProps !== undefined ? (
            <Scroll testID="inspector-scroll-memory" class="flex-1" contentClass="p-3 pb-6">
              <MemoryPanel {...props.memoryPanelProps} inDrawer={true} />
            </Scroll>
          ) : null}
          {!isMemoryMode() && showMind() && props.mind !== null ? (
            <Scroll testID="inspector-scroll-mind" class="flex-1" contentClass="p-3 pb-6">
              {renderMindBody(props.mind)}
            </Scroll>
          ) : null}
          {!isMemoryMode() && !(showMind() && props.mind !== null) && props.node !== null ? (
            <Scroll testID="inspector-scroll-brief" class="flex-1" contentClass="p-3 pb-6">
              {renderBriefBody(props.node)}
            </Scroll>
          ) : null}

          {/* Drawer footer */}
          {isMemoryMode() ? null : (
          <View class="flex-row items-center gap-2 border-t border-edge bg-surface px-4 py-2.5">
            {showMind() && props.mind !== null ? (
              <>
                <Button
                  testID="mind-absorb-all"
                  disabled={pendingCount() === 0}
                  onPress={() => props.onAbsorbAll(props.mind!.factoryId)}
                  class={`min-h-9 flex-1 items-center justify-center rounded-(--radius-sm) bg-accent px-3 py-1.5 disabled:opacity-40 ${focusRing}`}
                >
                  <Text class="text-(length:--text-label) font-semibold text-primary-ink">
                    {detailMode()
                      ? `串行 absorb 全部 (${pendingCount()})`
                      : `全部记住（${pendingCount()}）`}
                  </Text>
                </Button>
                <Button
                  testID="mind-footer-close"
                  onPress={props.onClose}
                  class={`min-h-9 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-3 py-1.5 ${focusRing}`}
                >
                  <Text class="text-(length:--text-label) text-ink-dim">
                    收起
                  </Text>
                </Button>
              </>
            ) : (
            <Button
              testID="inspector-footer-close"
              onPress={props.onClose}
              class={`min-h-9 flex-1 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-3 py-1.5 ${focusRing}`}
            >
              <Text class="text-(length:--text-label) text-ink-dim">
                收起简报
              </Text>
            </Button>
            )}
          </View>
          )}
        </View>
      ) : null}
    </>
  );
}
