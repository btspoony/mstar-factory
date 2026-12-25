import { Scroll, Text, View, effect, keymap, signal } from "nsh";
import { Button } from "nsh/base";
import type { MindcoreCandidateItem, MindcoreNodeSnapshot } from "../console-state-ports";
import type {
  CanvasNodeItem,
  CanvasNodeStatus,
  L2DecisionCardItem,
} from "../console-state-v3";
import { L2DecisionCard } from "./L2DecisionCard";

export interface NodeInspectorDrawerProps {
  readonly open: boolean;
  readonly mode: "brief" | "mind";
  readonly node: CanvasNodeItem | null;
  readonly mind: MindcoreNodeSnapshot | null;
  readonly l2Card: L2DecisionCardItem | null;
  readonly actionNotice?: string | null;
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

function candidateBadgeLabel(status: MindcoreCandidateItem["status"]): string {
  if (status === "pending") return "待归并";
  if (status === "promoted") return "已 promote";
  return "已 drop";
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

  const isVisible = () =>
    props.open && (props.node !== null || props.mind !== null);

  const showMind = () =>
    props.mind !== null && (props.mode === "mind" || props.node === null);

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
    if (showMind() && props.mind !== null) {
      return props.mind.label;
    }
    if (props.node !== null) {
      return `${props.node.roleLabel} · ${props.node.title}`;
    }
    return "";
  };

  const headerSub = () => {
    if (showMind() && props.mind !== null) {
      return `Knowledge rev ${props.mind.rev} · ${pendingCount()} 条待归并`;
    }
    if (props.node !== null) {
      return `${props.node.harness} · ${props.node.worktree} · 已运行 ${props.node.elapsed}`;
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
        {/* 1. Identity & status */}
        <View
          testID="brief-identity"
          class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3"
        >
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-(length:--text-label) font-semibold text-ink-dim">
              身份与运行态
            </Text>
            <View
              class={`rounded-(--radius-full) border px-2 py-0.5 ${STATUS_PILL_WRAP[node.status]}`}
            >
              <Text
                class={`text-(length:--text-label) font-semibold ${STATUS_PILL_TEXT[node.status]}`}
              >
                {`${STATUS_SYMBOL[node.status]} ${node.statusText}`}
              </Text>
            </View>
          </View>
          <View class="gap-1.5">
            <KvRow label="角色" value={`${node.roleLabel}（${node.title}）`} />
            <KvRow label="驱动引擎" value={`${node.harness} · ${node.model}`} />
            <KvRow label="分支目录" value={node.worktree} />
            <KvRow label="已运行" value={node.elapsed} />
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
            {node.brief}
          </Text>
        </View>

        {/* 3. Inline L2 decision card */}
        {props.l2Card !== null ? (
          <View testID="brief-inline-l2">
            <L2DecisionCard
              card={props.l2Card}
              compact
              onSelectOption={props.onSelectL2Option}
              onConfirm={props.onConfirmL2}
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
            onPress={() => props.onOpenMStarView(node)}
            class={`min-h-9 w-full items-center justify-center rounded-(--radius-sm) bg-accent px-3 py-1.5 ${focusRing}`}
          >
            <Text class="text-(length:--text-label) font-semibold text-primary-ink">
              在浏览器打开 MStar View
            </Text>
          </Button>
          <View class="flex-row items-center gap-2">
            <Button
              testID="brief-takeover-herdr"
              onPress={() => props.onTakeoverHerdr(node)}
              class={`min-h-9 flex-1 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-2.5 py-1.5 ${focusRing}`}
            >
              <Text class="text-(length:--text-label) font-semibold text-ink">
                在 Herdr 中接管
              </Text>
            </Button>
            <Button
              testID="brief-jump-mind"
              disabled={props.mind === null}
              onPress={() => props.onChangeMode("mind")}
              class={`min-h-9 flex-1 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-2.5 py-1.5 disabled:opacity-40 ${focusRing}`}
            >
              <Text class="text-(length:--text-label) font-semibold text-ink">
                查看项目心智
              </Text>
            </Button>
          </View>
        </View>

        {/* 5. Default-collapsed technical details */}
        <View class="rounded-(--radius-md) border border-edge bg-surface">
          <Button
            testID="brief-tech-toggle"
            accessibilityState={{ expanded: expandedNodeId() === node.id }}
            onPress={() =>
              expandedNodeId.set(
                expandedNodeId() === node.id ? null : node.id,
              )
            }
            class={`min-h-9 w-full flex-row items-center justify-between gap-2 rounded-(--radius-md) px-3 py-2 text-left ${focusRing}`}
          >
            <Text class="min-w-0 flex-1 text-(length:--text-label) font-semibold text-ink-dim">
              展开技术细节（变更文件 / 终端尾行 / hc 地址）
            </Text>
            <Text class="shrink-0 text-(length:--text-label) text-ink-faint">
              {expandedNodeId() === node.id ? "▲" : "▼"}
            </Text>
          </Button>

          {expandedNodeId() === node.id ? (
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
      {/* Multi-process access summary */}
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

      {/* Minimal permission matrix */}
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

      {/* Active Cognition notes */}
      <View class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3">
        <Text class="text-(length:--text-label) font-semibold text-ink-dim">
          {`生效 Cognition 判断（${mind.cognitionCount} 条）`}
        </Text>
        {mind.cognitionNotes.length === 0 ? (
          <Text class="text-(length:--text-label) text-ink-faint">
            当前暂无生效 Cognition 判断。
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
          {`待归并候选队列（${pendingCount()} 条待归并）`}
        </Text>
        {mind.candidates.length === 0 ? (
          <View class="rounded-(--radius-sm) border border-positive bg-surface-raised px-2.5 py-2">
            <Text class="text-(length:--text-label) text-positive">
              当前无待归并 capture 候选。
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
                        {candidateBadgeLabel(cand.status)}
                      </Text>
                    </View>
                  </View>
                  <Text class="text-(length:--text-label) text-ink">
                    {cand.text}
                  </Text>
                  <Text class="text-(length:--text-label) text-ink-faint">
                    {`${cand.source} · ${cand.kind}`}
                  </Text>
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
                          Hub 串行 promote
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
                          drop 丢弃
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
    </View>
  );

  return (
    <>
      {isVisible() ? (
        <View
          testID="node-inspector-drawer"
          role="dialog"
          accessibilityLabel="节点简报与心智检查抽屉"
          class="h-full w-full max-w-[440px] flex-col border-l border-edge-strong bg-surface-raised"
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

            {props.node !== null && props.mind !== null ? (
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
                    {`项目心智（${pendingCount()} 条候选）`}
                  </Text>
                </Button>
              </View>
            ) : null}
          </View>

          {/* Optional honest action notice */}
          {props.actionNotice != null && props.actionNotice.trim().length > 0 ? (
            <View
              testID="inspector-action-notice"
              class="border-b border-edge bg-bubble px-4 py-2"
            >
              <Text class="text-(length:--text-label) text-accent">
                {props.actionNotice}
              </Text>
            </View>
          ) : null}

          {/* Scrollable drawer body: separate conditional trees reset scroll to top on tab switch. */}
          {showMind() && props.mind !== null ? (
            <Scroll testID="inspector-scroll-mind" class="flex-1" contentClass="p-3 pb-6">
              {renderMindBody(props.mind)}
            </Scroll>
          ) : null}
          {!(showMind() && props.mind !== null) && props.node !== null ? (
            <Scroll testID="inspector-scroll-brief" class="flex-1" contentClass="p-3 pb-6">
              {renderBriefBody(props.node)}
            </Scroll>
          ) : null}

          {/* Drawer footer */}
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
                    {`串行 absorb 全部 (${pendingCount()})`}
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
        </View>
      ) : null}
    </>
  );
}
