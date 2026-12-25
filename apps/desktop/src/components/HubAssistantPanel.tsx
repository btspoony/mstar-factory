import { Scroll, Text, View, signal } from "nsh";
import { Button, Input } from "nsh/base";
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

export interface HubAssistantPanelProps {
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
                  唯一主线 · 永不新建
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
      </View>

      {/* Stream */}
      <Scroll testID="hub-assistant-stream" class="flex-1" contentClass="gap-3 p-3">
        {/* Zero-LLM Gate Pill (collapsed by default) */}
        <View class="gap-1.5">
          <Button
            testID="zero-llm-gate-pill"
            expanded={gateExpanded()}
            onPress={() => gateExpanded.set(!gateExpanded())}
            class={`min-h-8 w-full flex-row items-center justify-between gap-2 rounded-(--radius-full) border border-edge bg-surface-raised px-3 py-1 ${focusRing}`}
          >
            <Text class="min-w-0 flex-1 text-left text-(length:--text-label) text-ink-dim">
              {`零模型门禁 · 0 Token 已静默刷新 ${props.gateEvents.length} 条 hc 状态`}
            </Text>
            <Text class="shrink-0 text-(length:--text-label) text-ink-faint">
              {gateExpanded() ? "收起 ▴" : "展开 ▾"}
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
                      {event.text}
                    </Text>
                  </View>
                ))
              )}
            </View>
          ) : null}
        </View>

        {/* L1 Brief Messages */}
        {props.l1Messages.map((message) => (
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
            <Text class="text-(length:--text-copy) text-ink-dim">{message.text}</Text>
            {message.surfacePinned || message.surfaceProjected ? (
              <View
                testID={`l1-surface-bar-${message.id}`}
                class="flex-row flex-wrap items-center justify-between gap-2 rounded-(--radius-sm) border border-edge bg-surface px-2 py-1"
              >
                <View class="rounded-(--radius-full) border border-accent bg-bubble px-2 py-0.5">
                  <Text class="text-(length:--text-label) font-semibold text-accent">
                    {message.surfacePinned ? "已钉住" : "已投影至画布"}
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
        ))}

        {/* L2 Decision Cards */}
        {props.l2Cards.map((card) => (
          <L2DecisionCard
            card={card}
            highlighted={props.highlightedL2Id === card.id}
            onSelectOption={props.onSelectL2Option}
            onConfirm={props.onConfirmL2}
            onJumpNode={props.onJumpNode}
          />
        ))}

        {/* User & Assistant Messages */}
        {props.userMessages.map((message) => {
          const fromAssistant = () => message.sender === "assistant";
          return (
            <View
              testID={`hub-message-${message.id}`}
              class={`gap-1.5 rounded-(--radius-md) border p-3 ${
                fromAssistant()
                  ? "border-edge bg-surface-raised"
                  : "border-accent bg-bubble"
              }`}
            >
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-(length:--text-label) font-semibold text-ink">
                  {fromAssistant() ? props.assistantName : "你（Owner）"}
                </Text>
                <Text class="shrink-0 text-(length:--text-label) text-ink-faint">
                  {message.at}
                </Text>
              </View>
              <Text class="text-(length:--text-copy) text-ink">{message.text}</Text>
              {message.badge ? (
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
                    在画布中查看新节点 →
                  </Text>
                </Button>
              ) : null}
            </View>
          );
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

        <View class="gap-2 rounded-(--radius-md) border border-edge-strong bg-surface p-2 focus-within:ring-2 focus-within:ring-focus">
          <Input
            testID="hub-composer-input"
            accessibilityLabel={`对${props.assistantName}下达意图`}
            multiline
            submitBehavior="submit"
            value={props.draft}
            readonly={Boolean(props.sending)}
            placeholder={`对${props.assistantName}下达意图（原文直传）…`}
            class="min-h-[44px] w-full px-1 py-1 text-(length:--text-copy) text-ink"
            onChange={(event) => props.onChangeDraft(event.value)}
            onCompositionChange={(event) => composing.set(event.composing)}
            onSubmit={send}
          />
          <View class="flex-row items-center justify-between gap-2">
            <Text
              testID="hub-composer-status"
              class="min-w-0 flex-1 text-(length:--text-label) text-ink-faint"
            >
              {props.composerStatus ?? "通过 Foreman 会话发送"}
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
