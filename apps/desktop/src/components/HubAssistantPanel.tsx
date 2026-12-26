import { Scroll, Text, View, effect, signal, untracked, type InputRef } from "nsh";
import { Button, Input } from "nsh/base";
import { stripMstarIntentBlock } from "../console-state-copy";
import {
  MAX_ASSISTANT_NAME_LENGTH,
  normalizeAssistantName,
  type HubGateEventLine,
  type HubL1BriefMessage,
  type HubUserMessage,
  type L2DecisionCardItem,
} from "../console-state-v3";
import { L2DecisionCard } from "./L2DecisionCard";

export interface HubAssistantL1Item extends HubL1BriefMessage {
  readonly title?: string;
  readonly deliverable?: string;
  readonly surfaceId?: string;
  readonly surfacePinned?: boolean;
  readonly surfaceProjected?: boolean;
}

export interface HubAssistantUserItem extends HubUserMessage {
  readonly sender?: "user" | "assistant";
  readonly badge?: string;
  readonly targetNodeId?: string | null;
}

export type HubTimelineItem =
  | { readonly kind: "user"; readonly at: string; readonly sortAtMs?: number; readonly message: HubAssistantUserItem }
  | { readonly kind: "l1"; readonly at: string; readonly sortAtMs?: number; readonly message: HubAssistantL1Item }
  | { readonly kind: "l2"; readonly at: string; readonly sortAtMs?: number; readonly card: L2DecisionCardItem }
  | {
      readonly kind: "snapshot";
      readonly at: string;
      readonly sortAtMs?: number;
      readonly id: string;
      readonly title?: string;
      readonly text?: string;
      readonly lines?: readonly string[];
    };

interface HubAssistantPanelProps {
  readonly assistantName: string;
  readonly engineLabel: string;
  readonly gateEvents: readonly HubGateEventLine[];
  readonly l1Messages: readonly HubAssistantL1Item[];
  readonly l2Cards: readonly L2DecisionCardItem[];
  readonly userMessages: readonly HubAssistantUserItem[];
  readonly draft: string;
  readonly sending?: boolean;
  readonly composerStatus?: string;
  readonly highlightedL2Id?: string | null;
  readonly quickChips?: readonly string[];
  readonly detailMode?: boolean;
  readonly focusComposerSeq?: number;
  readonly hint?: { readonly kind: "info" | "ok" | "warn"; readonly icon: string; readonly text: string };
  readonly timeline?: readonly HubTimelineItem[];
  readonly onRename: (nextName: string) => void;
  readonly onOpenSettings: () => void;
  readonly onOpenContextModal: () => void;
  readonly onSelectL2Option: (cardId: string, optionId: string) => void;
  readonly onConfirmL2: (cardId: string) => void;
  readonly onJumpNode: (nodeId: string) => void;
  readonly onJumpSurface?: (surfaceId: string) => void;
  readonly onChangeDraft: (text: string) => void;
  readonly onSend: () => void;
  readonly onCancel?: () => void;
  readonly onQuickChip?: (text: string) => void;
}

const focusRing = "focus-visible:ring-2 focus-visible:ring-focus";

function timeSortKey(at: string | undefined): number {
  if (!at || at.trim() === "") return Number.POSITIVE_INFINITY;
  const clock = /(\d{1,2}):(\d{2})/.exec(at);
  if (clock !== null) return Number(clock[1]) * 60 + Number(clock[2]);
  const parsed = Date.parse(at);
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

function timelineSortKey(item: HubTimelineItem): number {
  const exactMs =
    item.sortAtMs ??
    (item.kind === "user" || item.kind === "l1"
      ? item.message.sortAtMs
      : item.kind === "l2"
        ? item.card.sortAtMs
        : undefined);
  if (exactMs !== undefined && Number.isFinite(exactMs)) return exactMs;
  return timeSortKey(item.at);
}

function orderedTimeline(items: readonly HubTimelineItem[]): readonly HubTimelineItem[] {
  return items
    .map((item, index) => ({ item, index, key: timelineSortKey(item) }))
    .sort((a, b) => (a.key !== b.key ? a.key - b.key : a.index - b.index))
    .map((entry) => entry.item);
}

/**
 * Right-hand persistent single-thread assistant panel sharing the same persona
 * as the 64x64 `PetDock` overlay. Never exposes a "New Chat" action.
 */
export function HubAssistantPanel(props: HubAssistantPanelProps) {
  const renaming = signal(false);
  const renameDraft = signal("");
  const renameError = signal<string | null>(null);
  const gateExpanded = signal(false);
  const composing = signal(false);
  const composerFocused = signal(false);
  let composerInput: InputRef | null = null;
  let lastFocusSeq = untracked(() => props.focusComposerSeq ?? 0);

  const focusComposer = () => {
    composerInput?.focus();
  };
  // Focus immediately and once more after the native press/commit settles so removing
  // the pressed confirm button cannot take keyboard focus back away.
  const restoreComposerFocus = () => {
    focusComposer();
    setTimeout(() => focusComposer(), 0);
  };
  effect(() => () => {
    composerInput = null;
  });

  effect(() => {
    const seq = props.focusComposerSeq ?? 0;
    if (seq === 0 || seq === lastFocusSeq) return;
    lastFocusSeq = seq;
    restoreComposerFocus();
  });

  const detailMode = () => props.detailMode === true;

  const timelineItems = (): readonly HubTimelineItem[] => {
    if (props.timeline !== undefined) return orderedTimeline(props.timeline);
    const items: HubTimelineItem[] = [
      ...props.userMessages
        .filter((message) => stripMstarIntentBlock(message.text).trim() !== "")
        .map((message): HubTimelineItem => ({ kind: "user", at: message.at, sortAtMs: message.sortAtMs, message })),
      ...props.l1Messages
        .filter((message) => stripMstarIntentBlock(message.text).trim() !== "")
        .map((message): HubTimelineItem => ({ kind: "l1", at: message.at, sortAtMs: message.sortAtMs, message })),
      ...props.l2Cards.map((card): HubTimelineItem => {
        const rawAt = (card as L2DecisionCardItem & { readonly at?: string }).at ?? card.resolvedAt ?? "";
        return { kind: "l2", at: rawAt, sortAtMs: card.sortAtMs, card };
      }),
    ];
    const ordered = orderedTimeline(items);
    const lastAt = ordered.length > 0 ? ordered[ordered.length - 1].at : "00:00";
    const openCount = props.l2Cards.filter((card) => card.resolvedOptionId === null).length;
    return orderedTimeline([
      ...ordered,
      {
        kind: "snapshot",
        at: lastAt,
        sortAtMs: Number.POSITIVE_INFINITY,
        id: "auto-summary",
        lines: [
          `${openCount} 件事等你拿主意`,
          `${props.l1Messages.length} 条进展简报 · ${props.userMessages.length} 条对话消息`,
        ],
      },
    ]);
  };

  const openRename = () => {
    renameDraft.set(props.assistantName);
    renameError.set(null);
    renaming.set(true);
  };

  const cancelRename = () => {
    renaming.set(false);
    renameError.set(null);
  };

  const submitRename = () => {
    const normalized = normalizeAssistantName(renameDraft());
    if (normalized === null) {
      renameError.set("名字不能为空");
      return;
    }
    renameError.set(null);
    renaming.set(false);
    props.onRename(normalized);
  };

  const send = () => {
    if (props.sending || composing() || props.draft.trim() === "") return;
    props.onSend();
  };

  const confirmL2 = (cardId: string) => {
    props.onConfirmL2(cardId);
    restoreComposerFocus();
  };

  const renderUserMessage = (message: HubAssistantUserItem) => {
    const fromAssistant = message.sender === "assistant";
    const text = stripMstarIntentBlock(message.text).trim();
    return (
      <View
        testID={`hub-message-${message.id}`}
        class={`gap-1.5 rounded-(--radius-md) border p-3 ${
          fromAssistant
            ? "border-edge bg-surface-raised"
            : "border-accent bg-bubble"
        }`}
      >
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-(length:--text-label) font-semibold text-ink">
            {fromAssistant ? props.assistantName : "你"}
          </Text>
          <Text class="shrink-0 text-(length:--text-label) text-ink-faint">
            {message.at}
          </Text>
        </View>
        <Text class="text-(length:--text-copy) text-ink">{text}</Text>
        {message.badge && detailMode() ? (
          <View class="self-start rounded-(--radius-full) border border-accent bg-bubble px-2 py-0.5">
            <Text class="text-(length:--text-label) font-semibold text-accent">
              {message.badge}
            </Text>
          </View>
        ) : null}
        {message.targetNodeId ? (
          <Button
            testID={`hub-msg-jump-${message.id}`}
            onPress={() => props.onJumpNode(message.targetNodeId!)}
            class={`self-start min-h-7 items-center justify-center rounded-(--radius-sm) border border-edge bg-surface px-2 py-0.5 ${focusRing}`}
          >
            <Text class="text-(length:--text-label) text-accent">
              在看板中查看 →
            </Text>
          </Button>
        ) : null}
      </View>
    );
  };

  const renderL1Message = (message: HubAssistantL1Item) => {
    const text = stripMstarIntentBlock(message.text).trim();
    return (
      <View
        testID={`l1-message-${message.id}`}
        class="gap-1.5 rounded-(--radius-md) border border-edge bg-surface-raised p-3"
      >
        <View class="flex-row items-center justify-between gap-2">
          <Text class="min-w-0 flex-1 text-(length:--text-label) font-semibold text-ink">
            {`${props.assistantName} · ${message.title ?? message.sender}`}
          </Text>
          <Text class="shrink-0 text-(length:--text-label) text-ink-faint">
            {message.at}
          </Text>
        </View>
        {text !== "" ? <Text class="text-(length:--text-copy) text-ink-dim">{text}</Text> : null}
        {message.surfacePinned || message.surfaceProjected ? (
          <View
            testID={`l1-surface-bar-${message.id}`}
            class="flex-row flex-wrap items-center justify-between gap-2 rounded-(--radius-sm) border border-edge bg-surface px-2 py-1"
          >
            <View class="rounded-(--radius-full) border border-accent bg-bubble px-2 py-0.5">
              <Text class="text-(length:--text-label) font-semibold text-accent">
                {detailMode() ? (message.surfacePinned ? "已钉住" : "已投影至画布") : (message.surfacePinned ? "已置顶" : "已同步到看板")}
              </Text>
            </View>
            {message.surfaceId && props.onJumpSurface ? (
              <Button
                testID={`l1-surface-jump-${message.id}`}
                onPress={() => props.onJumpSurface?.(message.surfaceId!)}
                class={`min-h-6 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-2 py-0.5 ${focusRing}`}
              >
                <Text class="text-(length:--text-label) font-semibold text-ink">
                  查看看板
                </Text>
              </Button>
            ) : null}
          </View>
        ) : null}
        {message.deliverable ? (
          <View class="flex-row items-center justify-between gap-2 rounded-(--radius-sm) border border-edge bg-surface px-2.5 py-1.5">
            <Text class="min-w-0 flex-1 text-(length:--text-label) text-ink">
              {message.deliverable}
            </Text>
            {message.targetNodeId ? (
              <Button
                testID={`l1-jump-${message.id}`}
                onPress={() => props.onJumpNode(message.targetNodeId!)}
                class={`min-h-7 shrink-0 items-center justify-center rounded-(--radius-sm) border border-edge bg-surface-raised px-2 py-0.5 ${focusRing}`}
              >
                <Text class="text-(length:--text-label) text-accent">打开简报</Text>
              </Button>
            ) : null}
          </View>
        ) : message.targetNodeId ? (
          <View class="flex-row justify-end">
            <Button
              testID={`l1-jump-${message.id}`}
              onPress={() => props.onJumpNode(message.targetNodeId!)}
              class={`min-h-7 items-center justify-center rounded-(--radius-sm) border border-edge bg-surface px-2 py-0.5 ${focusRing}`}
            >
              <Text class="text-(length:--text-label) text-accent">打开简报</Text>
            </Button>
          </View>
        ) : null}
      </View>
    );
  };

  const renderSnapshot = (
    item: Extract<HubTimelineItem, { readonly kind: "snapshot" }>,
  ) => (
    <View
      testID={`hub-snapshot-${item.id}`}
      class="gap-1.5 rounded-(--radius-md) border border-accent bg-bubble p-3"
    >
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-(length:--text-label) font-semibold text-accent">
          {detailMode() ? "OpenUI 动态摘要卡" : (item.title ?? "此刻全局速览")}
        </Text>
        <Text class="text-(length:--text-label) text-ink-faint">{item.at}</Text>
      </View>
      {item.text !== undefined && stripMstarIntentBlock(item.text).trim() !== "" ? (
        <Text class="text-(length:--text-copy) text-ink">
          {stripMstarIntentBlock(item.text).trim()}
        </Text>
      ) : null}
      {(item.lines ?? []).map((line) => (
        <Text class="text-(length:--text-label) text-ink-dim">{line}</Text>
      ))}
    </View>
  );

  const defaultComposerStatus = () =>
    detailMode() ? `通过 Foreman 会话发送` : `发送给${props.assistantName}`;

  return (
    <View
      testID="hub-assistant-panel"
      accessibilityLabel="总助理常驻流"
      class="h-full min-h-0 flex-1 flex-col border-l border-edge bg-surface"
    >
      {/* Header: Unified persona, persistent single-thread badge, inline rename, capsules */}
      <View class="gap-2 border-b border-edge bg-surface-raised px-3 py-2.5">
        {renaming() ? (
          <View class="gap-1">
            <View class="flex-row items-center gap-1.5">
              <Input
                testID="assistant-rename-input"
                accessibilityLabel="输入总助理新名字"
                maxLength={MAX_ASSISTANT_NAME_LENGTH}
                value={renameDraft()}
                onChange={(event) => {
                  renameDraft.set(event.value);
                  if (renameError() !== null) renameError.set(null);
                }}
                onSubmit={submitRename}
                class="min-h-8 min-w-0 flex-1 rounded-(--radius-sm) border border-edge-strong bg-surface px-2 py-1 text-(length:--text-label) text-ink focus-within:ring-2 focus-within:ring-focus"
              />
              <Button
                testID="assistant-rename-save"
                onPress={submitRename}
                class={`min-h-8 items-center justify-center rounded-(--radius-sm) bg-accent px-2.5 py-1 ${focusRing}`}
              >
                <Text class="text-(length:--text-label) font-semibold text-primary-ink">保存</Text>
              </Button>
              <Button
                testID="assistant-rename-cancel"
                onPress={cancelRename}
                class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge bg-surface px-2 py-1 ${focusRing}`}
              >
                <Text class="text-(length:--text-label) text-ink-dim">取消</Text>
              </Button>
            </View>
            {renameError() !== null ? (
              <Text testID="assistant-rename-error" class="text-(length:--text-label) text-warn">
                {renameError()}
              </Text>
            ) : null}
          </View>
        ) : (
          <View class="flex-row items-center justify-between gap-2">
            <View class="min-w-0 flex-1 flex-row flex-wrap items-center gap-1.5">
              <Text
                testID="assistant-header-name"
                class="text-(length:--text-heading) font-semibold text-ink"
              >
                {props.assistantName}
              </Text>
              <View class="rounded-(--radius-full) border border-edge bg-surface px-2 py-0.5">
                <Text class="text-(length:--text-label) text-ink-faint">
                  一直在岗 · 同一主线
                </Text>
              </View>
              <Button
                testID="assistant-rename-trigger"
                accessibilityLabel="自定义总助理与桌宠名字"
                onPress={openRename}
                class={`min-h-6 items-center justify-center rounded-(--radius-sm) border border-edge bg-surface px-2 py-0.5 ${focusRing}`}
              >
                <Text class="text-(length:--text-label) text-ink-dim">改名</Text>
              </Button>
            </View>
          </View>
        )}

        <Button
          testID="zero-llm-gate-pill"
          accessibilityLabel="查看后台值守过滤记录"
          expanded={gateExpanded()}
          onPress={() => gateExpanded.set(!gateExpanded())}
          class={`min-h-7 w-full flex-row items-center justify-between gap-2 rounded-(--radius-full) border px-2.5 py-0.5 ${focusRing} ${
            detailMode() ? "border-edge bg-surface" : "border-edge bg-bubble"
          }`}
        >
          <Text class="min-w-0 flex-1 text-left text-(length:--text-label) text-ink-dim">
            {detailMode()
              ? `零模型门禁 · 0 Token · 0.6E 上下文交接 · 已过滤 ${props.gateEvents.length} 条`
              : `安静值守中 · 已自动替你挡掉 ${props.gateEvents.length} 条琐碎播报`}
          </Text>
          <Text class="shrink-0 text-(length:--text-label) text-ink-faint">
            {gateExpanded() ? "收起 ▴" : "▾"}
          </Text>
        </Button>

        {gateExpanded() ? (
          <View
            testID="zero-llm-gate-log"
            class="gap-1 rounded-(--radius-sm) border border-edge bg-surface-raised p-2.5"
          >
            {props.gateEvents.length === 0 ? (
              <Text class="text-(length:--text-label) text-ink-faint">
                暂无静默刷新事件
              </Text>
            ) : (
              props.gateEvents.map((event) => (
                <View class="flex-row items-start gap-2">
                  <Text class="shrink-0 text-(length:--text-label) text-ink-faint">
                    {event.at}
                  </Text>
                  <Text class="min-w-0 flex-1 text-(length:--text-label) text-ink-dim">
                    {detailMode() ? stripMstarIntentBlock(event.text) : "已自动收起一条琐碎状态播报"}
                  </Text>
                </View>
              ))
            )}
          </View>
        ) : null}

        {detailMode() ? (
          <View class="flex-row flex-wrap items-center gap-1.5">
            <Button
              testID="assistant-engine-capsule"
              accessibilityLabel="前往驱动与设置"
              onPress={props.onOpenSettings}
              class={`min-h-7 flex-row items-center gap-1 rounded-(--radius-full) border border-edge bg-surface px-2.5 py-0.5 ${focusRing}`}
            >
              <Text class="text-(length:--text-label) text-ink-faint">驱动引擎：</Text>
              <Text class="text-(length:--text-label) font-semibold text-accent">
                {props.engineLabel}
              </Text>
            </Button>
            <Button
              testID="assistant-context-pill"
              accessibilityLabel="查看 4 段上下文与异步交接头"
              onPress={props.onOpenContextModal}
              class={`min-h-7 items-center justify-center rounded-(--radius-full) border border-edge bg-surface px-2.5 py-0.5 ${focusRing}`}
            >
              <Text class="text-(length:--text-label) text-ink-dim">
                上下文 · 0.6E 异步交接头
              </Text>
            </Button>
          </View>
        ) : (
          <View class="flex-row items-center">
            <Button
              testID="assistant-context-pill"
              accessibilityLabel="查看上下文交接摘要"
              onPress={props.onOpenContextModal}
              class={`min-h-6 items-center justify-center rounded-(--radius-full) px-1 py-0.5 ${focusRing}`}
            >
              <Text class="text-(length:--text-label) text-ink-faint">查看上下文交接摘要</Text>
            </Button>
          </View>
        )}
      </View>

      {/* Independent light hint zone: one compact row, never appended per message */}
      <View
        testID="hub-light-hints"
        class="min-h-6 flex-row items-center gap-2 border-b border-edge bg-surface px-3 py-1"
      >
        <Text
          testID="hub-light-hint-text"
          class="min-w-0 flex-1 text-(length:--text-label) text-ink-faint"
        >
          {props.hint !== undefined
            ? `${props.hint.icon} ${stripMstarIntentBlock(props.hint.text)}`
            : "✦ 消息、简报与拍板卡按时间排在这一条线上"}
        </Text>
      </View>

      {/* Single interleaved timeline */}
      <Scroll testID="hub-assistant-stream" class="flex-1" contentClass="gap-3 p-3">
        {timelineItems().map((item) => {
          switch (item.kind) {
            case "user":
              return renderUserMessage(item.message);
            case "l1":
              return renderL1Message(item.message);
            case "l2":
              return (
                <L2DecisionCard
                  card={item.card}
                  detailMode={detailMode()}
                  highlighted={props.highlightedL2Id === item.card.id}
                  onSelectOption={props.onSelectL2Option}
                  onConfirm={confirmL2}
                  onJumpNode={props.onJumpNode}
                />
              );
            case "snapshot":
              return renderSnapshot(item);
          }
        })}
      </Scroll>

      {/* Composer */}
      <View class="gap-2 border-t border-edge bg-surface-raised px-3 py-2.5">
        {props.quickChips && props.quickChips.length > 0 && props.onQuickChip ? (
          <View testID="hub-quick-chips" class="flex-row flex-wrap gap-1.5">
            {props.quickChips.map((chip, index) => (
              <Button
                testID={`hub-quick-chip-${index}`}
                onPress={() => props.onQuickChip?.(chip)}
                class={`min-h-7 items-center justify-center rounded-(--radius-full) border border-edge bg-surface px-2.5 py-0.5 ${focusRing}`}
              >
                <Text class="text-(length:--text-label) text-ink-dim">{chip}</Text>
              </Button>
            ))}
          </View>
        ) : null}

        <View
          class={`gap-2 rounded-(--radius-md) border bg-surface p-2 focus-within:ring-2 focus-within:ring-focus ${
            composerFocused() ? "border-accent" : "border-edge-strong"
          }`}
        >
          <Input
            ref={(node: InputRef) => {
              composerInput = node;
            }}
            testID="hub-composer-input"
            accessibilityLabel={`对${props.assistantName}下达意图`}
            multiline
            submitBehavior="submit"
            value={props.draft}
            readonly={Boolean(props.sending)}
            placeholder={`对${props.assistantName}说说你的想法或偏好…`}
            class="min-h-[44px] w-full px-1 py-1 text-(length:--text-copy) text-ink"
            onChange={(event) => props.onChangeDraft(event.value)}
            onFocus={() => composerFocused.set(true)}
            onBlur={() => composerFocused.set(false)}
            onCompositionChange={(event) => composing.set(event.composing)}
            onSubmit={send}
          />
          <View class="flex-row items-center justify-between gap-2">
            <Text
              testID="hub-composer-status"
              class="min-w-0 flex-1 text-(length:--text-label) text-ink-faint"
            >
              {props.composerStatus ?? defaultComposerStatus()}
            </Text>
            <View class="shrink-0 flex-row items-center gap-1.5">
              {props.sending && props.onCancel !== undefined ? (
                <Button
                  testID="composer-cancel"
                  accessibilityLabel="停止生成"
                  onPress={() => props.onCancel?.()}
                  class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-2.5 py-1 ${focusRing}`}
                >
                  <Text class="text-(length:--text-label) font-semibold text-ink">
                    停止生成
                  </Text>
                </Button>
              ) : null}
              <Button
                testID="hub-composer-send"
                accessibilityLabel="发送指令"
                disabled={Boolean(props.sending) || props.draft.trim() === ""}
                onPress={send}
                class={`min-h-8 items-center justify-center rounded-(--radius-sm) bg-accent px-3 py-1 disabled:opacity-40 ${focusRing}`}
              >
                <Text class="text-(length:--text-label) font-semibold text-primary-ink">
                  {props.sending ? "发送中…" : "发送"}
                </Text>
              </Button>
            </View>
          </View>
        </View>
      </View>
    </View>
  );
}
