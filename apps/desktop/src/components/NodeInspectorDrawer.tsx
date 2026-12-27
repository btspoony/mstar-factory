import { Clipboard, Scroll, Text, View, effect, keymap, signal } from "nsh";
import { Button, Input } from "nsh/base";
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
import type { FactoryExecResult } from "../factory-exec";
import type { SingleProcessHub } from "../single-process-hub";
import { L2DecisionCard } from "./L2DecisionCard";
import { MemoryPanel, type MemoryPanelProps } from "./MemoryPanel";
import { bossRoleLabel, bossStatusLabel, stripMstarIntentBlock } from "../console-state-copy";
import { formatSceneElapsed } from "../console-state-scene";
import {
  COPIED_LABEL,
  COPY_FAILED_LABEL,
  COPY_UNCONFIRMED_LABEL,
  copyGuideCommand,
} from "../guide-copy";
import type { SceneActorIR, SceneRefusalNoticeIR } from "./scene-ir-contract";

interface HubDrawerV05Methods {
  steerActor?: (
    actorId: string,
    prompt: string,
  ) => Promise<FactoryExecResult<{ readonly sent: boolean }>>;
  getLatestRefusal?: () => SceneRefusalNoticeIR | null;
  clearLatestRefusal?: () => void;
}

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
  readonly hub?: SingleProcessHub | null;
  readonly actor?: SceneActorIR | null;
  readonly refusalNotice?: SceneRefusalNoticeIR | null;
  readonly onRetryRefusal?: () => boolean | Promise<boolean>;
  readonly refusalRetryAvailable?: boolean;
  readonly onAdoptPreview?: (sourceFactoryId: string) => void;
  readonly onAdopt?: (
    item: { readonly recordId?: string; readonly entryId?: string },
  ) => void;
}

const focusRing = "focus-visible:ring-2 focus-visible:ring-focus";

const REFUSAL_LAYER1_COPY: Readonly<Record<string, string>> = {
  RATE_LIMITED: "服务繁忙，进度已保留。",
  QUOTA_EXCEEDED: "额度已用完，进度已保留。",
  MODEL_NOT_FOUND: "当前模型不可用，请切换模型后重试。",
  CONTEXT_OVERFLOW: "上下文已满，请精简后继续。",
};

export function refusalLayer1Copy(code: string): string {
  return REFUSAL_LAYER1_COPY[code] ?? "本次请求未完成，进度已保留。";
}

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

  const expandedToolIds = signal<Readonly<Record<string, boolean>>>({});
  const steerDraft = signal("");
  const steerSending = signal(false);
  const steerNotice = signal<string | null>(null);
  const copyState = signal<{ readonly token: string; readonly label: string } | null>(null);
  const dismissedRefusal = signal<SceneRefusalNoticeIR | null>(null);
  const refusalRetrying = signal(false);
  const refusalRetryError = signal<string | null>(null);

  const clockNowMs = signal(Date.now());
  effect(() => {
    if (!props.open || isMemoryMode()) return;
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

  const formatCount = (value: number | null | undefined): string =>
    value === null || value === undefined || !Number.isFinite(value) ? "—" : value.toLocaleString();

  const currentStep = (): string | null => {
    const step = props.actor?.currentStep;
    return typeof step === "string" && step.trim() !== "" ? step : null;
  };

  const sendSteer = async (node: CanvasNodeItem): Promise<void> => {
    const prompt = steerDraft().trim();
    if (prompt === "" || steerSending()) return;
    const hub = props.hub as (SingleProcessHub & HubDrawerV05Methods) | null | undefined;
    const steerActor = hub?.steerActor;
    if (typeof steerActor !== "function") {
      steerNotice.set("补充指示未发送：当前连接不支持发送补充指示。");
      return;
    }
    steerSending.set(true);
    steerNotice.set(null);
    try {
      const steerAddress = props.actor?.address?.trim() || node.addr;
      const result = await steerActor.call(hub, steerAddress, prompt);
      if (result.ok && result.value.sent) {
        steerDraft.set("");
        steerNotice.set("已发送补充指示");
      } else if (result.ok) {
        steerNotice.set("补充指示未发送，团队当前未接收。");
      } else {
        steerNotice.set(`补充指示发送失败（${result.code}），请稍后重试。`);
      }
    } catch {
      steerNotice.set("补充指示发送失败，请稍后重试。");
    } finally {
      steerSending.set(false);
    }
  };

  const retryRefusal = async (notice: SceneRefusalNoticeIR): Promise<void> => {
    const onRetry = props.onRetryRefusal;
    if (
      !notice.retryable ||
      typeof onRetry !== "function" ||
      props.refusalRetryAvailable === false ||
      refusalRetrying()
    ) {
      return;
    }
    refusalRetrying.set(true);
    refusalRetryError.set(null);
    try {
      // Only clear the refusal after the caller's real re-dispatch reports admission.
      if (await onRetry()) {
        const hub = props.hub as (SingleProcessHub & HubDrawerV05Methods) | null | undefined;
        const clearLatest = hub?.clearLatestRefusal;
        if (typeof clearLatest === "function") clearLatest.call(hub);
        dismissedRefusal.set(notice);
      } else {
        refusalRetryError.set("重试未完成，请重新发送上一条消息。");
      }
    } catch {
      refusalRetryError.set("重试未完成，请重新发送上一条消息。");
    } finally {
      refusalRetrying.set(false);
    }
  };

  const renderRefusalBanner = () => {
    const hub = (props.hub ?? null) as (SingleProcessHub & HubDrawerV05Methods) | null;
    const getLatest = hub?.getLatestRefusal;
    const notice = props.refusalNotice ?? (typeof getLatest === "function" ? getLatest.call(hub) : null);
    if (notice === null || dismissedRefusal() === notice) return null;
    const canRetry =
      notice.retryable &&
      typeof props.onRetryRefusal === "function" &&
      props.refusalRetryAvailable !== false;
    return (
      <View
        testID="refusal-banner"
        role="alert"
        class="flex-row flex-wrap items-center justify-between gap-2 border-b border-edge bg-surface px-4 py-2"
      >
        {detailMode() ? (
          <View class="min-w-0 flex-1 gap-0.5">
            <Text testID="refusal-code" class="text-(length:--text-label) font-semibold text-warn">
              {notice.code}
            </Text>
            <Text class="text-(length:--text-label) text-ink-dim">
              {notice.retryable ? `可安全重试 · ${notice.message}` : `暂不可直接重试 · ${notice.message}`}
            </Text>
          </View>
        ) : (
          <Text testID="refusal-summary" class="min-w-0 flex-1 text-(length:--text-copy) text-ink">
            {refusalLayer1Copy(notice.code)}
          </Text>
        )}
        <View class="shrink-0 flex-row flex-wrap items-center gap-1.5">
          {canRetry ? (
            <Button
              testID="refusal-retry"
              disabled={refusalRetrying()}
              onPress={() => void retryRefusal(notice)}
              class={`min-h-7 items-center justify-center rounded-(--radius-sm) border border-warn bg-surface-raised px-2.5 py-0.5 disabled:opacity-40 ${focusRing}`}
            >
              <Text class="text-(length:--text-label) font-semibold text-warn">
                {refusalRetrying() ? "重试中……" : "重试"}
              </Text>
            </Button>
          ) : null}
          {!notice.retryable ? (
            <Text testID="refusal-guidance" class="text-(length:--text-label) text-ink-dim">
              请调整后重新发送。
            </Text>
          ) : !canRetry ? (
            <Text testID="refusal-guidance" class="text-(length:--text-label) text-ink-dim">
              请重新发送上一条消息。
            </Text>
          ) : null}
          {refusalRetryError() !== null ? (
            <Text testID="refusal-retry-error" class="text-(length:--text-label) text-warn">
              {refusalRetryError()}
            </Text>
          ) : null}
          <Button
            testID="refusal-dismiss"
            onPress={() => dismissedRefusal.set(notice)}
            class={`min-h-7 items-center justify-center rounded-(--radius-sm) border border-edge px-2 py-0.5 ${focusRing}`}
          >
            <Text class="text-(length:--text-label) text-ink-faint">收起</Text>
          </Button>
        </View>
      </View>
    );
  };

  const copyResumeToken = async (token: string): Promise<void> => {
    const result = await copyGuideCommand({ command: token }, Clipboard);
    copyState.set({
      token,
      label:
        result === "copied"
          ? COPIED_LABEL
          : result === "unconfirmed"
            ? COPY_UNCONFIRMED_LABEL
            : COPY_FAILED_LABEL,
    });
  };

  const renderToolCalls = () => {
    const calls = props.actor?.recentToolCalls ?? [];
    return (
      <View
        testID="tool-call-update-section"
        class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3"
      >
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-(length:--text-label) font-semibold text-ink-dim">tool_call_update</Text>
          <Text class="text-(length:--text-label) text-ink-faint">点击条目展开 diff</Text>
        </View>
        {calls.length === 0 ? (
          <Text class="text-(length:--text-label) text-ink-faint">—</Text>
        ) : (
          <View class="gap-2">
            {calls.map((call) => {
              const expanded = expandedToolIds()[call.id] === true;
              const pillWrap =
                call.status === "completed"
                  ? "border-positive bg-surface"
                  : call.status === "failed"
                    ? "border-danger bg-surface"
                    : call.status === "running"
                      ? "border-accent bg-bubble"
                      : "border-edge bg-surface";
              const pillText =
                call.status === "completed"
                  ? "text-positive"
                  : call.status === "failed"
                    ? "text-danger"
                    : call.status === "running"
                      ? "text-accent"
                      : "text-ink-dim";
              return (
                <View
                  testID={`tool-call-${call.id}`}
                  class="gap-1.5 rounded-(--radius-sm) border border-edge bg-surface-raised"
                >
                  <Button
                    testID={`tool-call-toggle-${call.id}`}
                    accessibilityState={{ expanded }}
                    onPress={() =>
                      expandedToolIds.set({
                        ...expandedToolIds(),
                        [call.id]: !expanded,
                      })
                    }
                    class={`min-h-8 w-full flex-row items-center justify-between gap-2 rounded-(--radius-sm) px-2.5 py-1 text-left ${focusRing}`}
                  >
                    <Text class="min-w-0 flex-1 text-(length:--text-label) font-semibold text-ink">
                      {call.name}
                    </Text>
                    <View class="shrink-0 flex-row items-center gap-1.5">
                      {call.exitCode !== undefined ? (
                        <Text class="text-(length:--text-label) text-ink-faint">
                          {`exit ${call.exitCode}`}
                        </Text>
                      ) : null}
                      <View class={`rounded-(--radius-full) border px-2 py-0.5 ${pillWrap}`}>
                        <Text class={`text-(length:--text-label) font-semibold ${pillText}`}>
                          {call.status}
                        </Text>
                      </View>
                    </View>
                  </Button>
                  {expanded ? (
                    call.diff !== undefined && call.diff !== "" ? (
                      <View
                        testID={`tool-call-diff-${call.id}`}
                        class="gap-0.5 rounded-(--radius-sm) border border-edge bg-code-bg px-2.5 py-1.5"
                      >
                        {call.diff.split("\n").map((line) => (
                          <Text
                            class={`text-(length:--text-label) ${
                              line.startsWith("+")
                                ? "text-positive"
                                : line.startsWith("-")
                                  ? "text-danger"
                                  : "text-ink-dim"
                            }`}
                          >
                            {line}
                          </Text>
                        ))}
                      </View>
                    ) : (
                      <Text class="px-2.5 pb-1 text-(length:--text-label) text-ink-faint">—</Text>
                    )
                  ) : null}
                </View>
              );
            })}
          </View>
        )}
      </View>
    );
  };

  const renderUsageView = (node: CanvasNodeItem) => {
    const usage = props.actor?.usage;
    const used = usage?.contextWindowUsed ?? null;
    const size = usage?.contextWindowSize ?? null;
    const pct =
      used !== null && size !== null && size > 0
        ? Math.min(100, Math.max(0, Math.round((used / size) * 100)))
        : null;
    const token = props.actor?.resumeToken ?? "";
    const copy = copyState();
    const resumeLabel =
      copy !== null && copy.token === token ? copy.label : `${token} · 复制`;
    const branch = props.actor?.branch ?? node.worktree;
    return (
      <View
        testID="usage-view-section"
        class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3"
      >
        <Text class="text-(length:--text-label) font-semibold text-ink-dim">UsageView</Text>
        <View class="gap-1">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-(length:--text-label) text-ink">
              {`上下文 ${formatCount(used)} / ${formatCount(size)}`}
            </Text>
            <Text testID="usage-context-pct" class="text-(length:--text-label) text-ink-dim">
              {pct !== null ? `${pct}%` : "—"}
            </Text>
          </View>
          <View class="h-1.5 w-full overflow-hidden rounded-(--radius-full) border border-edge bg-code-bg">
            {pct !== null ? (
              <View
                testID="usage-context-bar"
                class="h-full bg-accent"
                style={{ width: `${pct}%` }}
              />
            ) : null}
          </View>
        </View>
        <View class="gap-1.5">
          <KvRow label="inputTokens" value={formatCount(usage?.inputTokens)} />
          <KvRow label="outputTokens" value={formatCount(usage?.outputTokens)} />
          <KvRow label="cacheReadTokens" value={formatCount(usage?.cacheReadTokens)} />
          <KvRow label="cacheWriteTokens" value={formatCount(usage?.cacheWriteTokens)} />
          <KvRow label="reasoningTokens" value={formatCount(usage?.reasoningTokens)} />
          <KvRow
            label="costUsd"
            value={usage?.costUsd !== null && usage?.costUsd !== undefined ? `$${usage.costUsd}` : "—"}
          />
          <View class="flex-row items-start gap-2">
            <Text class="w-20 shrink-0 text-(length:--text-label) text-ink-faint">
              resumeToken
            </Text>
            {token !== "" ? (
              <Button
                testID="resume-token-copy"
                onPress={() => void copyResumeToken(token)}
                class={`min-h-6 min-w-0 flex-1 items-start rounded-(--radius-sm) px-1 py-0.5 text-left ${focusRing}`}
              >
                <Text class="text-(length:--text-label) text-accent">{resumeLabel}</Text>
              </Button>
            ) : (
              <Text testID="resume-token-empty" class="text-(length:--text-label) text-ink">
                —
              </Text>
            )}
          </View>
          <KvRow label="hc address" value={props.actor?.address ?? node.addr} />
          <KvRow label="branch" value={branch && branch !== "未提供" && branch !== "未标注" ? branch : "—"} />
        </View>
      </View>
    );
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
          {currentStep() !== null ? (
            <View testID="brief-current-step" class="pt-1">
              <KvRow label="当前进展" value={currentStep()!} />
            </View>
          ) : null}
          <Text class="text-(length:--text-copy) leading-[22px] text-ink">
            {stripMstarIntentBlock(node.brief)}
          </Text>
          {node.status === "running" && !isTakingOverNode(node) ? (
            <View
              testID="steer-section"
              class="gap-1.5 border-t border-dashed border-edge pt-2"
            >
              <Text class="text-(length:--text-label) text-ink-faint">
                {detailMode() ? "补充指示 · Session.steer" : "补充指示"}
              </Text>
              <View class="flex-row items-center gap-2">
                <Input
                  testID="steer-input"
                  accessibilityLabel="补充指示"
                  placeholder="例如：先补深色对比……"
                  value={steerDraft()}
                  readonly={steerSending()}
                  onChange={(event) => steerDraft.set(event.value)}
                  onSubmit={() => void sendSteer(node)}
                  class="min-h-8 min-w-0 flex-1 rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-2.5 py-1 text-(length:--text-label) text-ink"
                />
                <Button
                  testID="steer-send"
                  disabled={steerSending() || steerDraft().trim() === ""}
                  onPress={() => void sendSteer(node)}
                  class={`min-h-8 shrink-0 items-center justify-center rounded-(--radius-sm) bg-accent px-3 py-1 disabled:opacity-40 ${focusRing}`}
                >
                  <Text class="text-(length:--text-label) font-semibold text-primary-ink">
                    {steerSending() ? "发送中……" : "发送"}
                  </Text>
                </Button>
              </View>
              {steerNotice() !== null ? (
                <Text testID="steer-notice" class="text-(length:--text-label) text-ink-dim">
                  {steerNotice()}
                </Text>
              ) : null}
            </View>
          ) : null}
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

        {detailMode() ? renderToolCalls() : null}
        {detailMode() ? renderUsageView(node) : null}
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
          工具权限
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
              只读预览（共 {props.adoptPreview.records.length} 条），确认后才写入。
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

          {!isMemoryMode() ? renderRefusalBanner() : null}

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
