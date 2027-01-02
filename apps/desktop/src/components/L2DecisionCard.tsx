import { Text, View, type ViewRef } from "nsh";
import { Button } from "nsh/base";
import { stripMstarIntentBlock } from "../console-state-copy";
import type { L2DecisionCardItem, L2DeliveryFeedback } from "../console-state-v3";
import { DecorativeGlyph } from "./ui-primitives";

interface L2DecisionCardProps {
  readonly card: L2DecisionCardItem;
  readonly compact?: boolean;
  readonly highlighted?: boolean;
  readonly cardRef?: (node: ViewRef) => void;
  readonly detailMode?: boolean;
  readonly synced?: boolean;
  readonly syncNote?: string | null;
  readonly onSelectOption: (cardId: string, optionId: string) => void;
  readonly onConfirm: (cardId: string) => void;
  readonly onRetryL2?: (cardId: string) => void;
  readonly onConfirmFocus?: () => void;
  readonly onJumpNode?: (nodeId: string) => void;
}

const DEFAULT_DISCONNECTED_SYNC_NOTE = "本次选择已记录在当前会话；MStar View 同步桥接尚未接入。";
const focusRing = "focus-visible:ring-2 focus-visible:ring-focus";

function bossProse(text: string): string {
  return stripMstarIntentBlock(text)
    .replace(/告警编号\s+\S+\s*·\s*/g, "")
    .replace(/在 Herdr 中接管/g, "亲自接手处理")
    .replace(/Herdr/g, "团队终端")
    .replace(/MStar View/g, "在线看板")
    .trim();
}

function SpecRow(props: { readonly label: string; readonly value: string }) {
  return (
    <View class="flex-row items-start gap-2">
      <Text class="w-14 shrink-0 text-(length:--text-label) text-ink-faint">
        {props.label}
      </Text>
      <Text class="min-w-0 flex-1 text-(length:--text-label) text-ink-dim">
        {props.value}
      </Text>
    </View>
  );
}

/**
 * 5-field L2 decision card shared by `HubAssistantPanel` and `NodeInspectorDrawer`.
 * Strictly enforces ZERO preselection: `确认拍板` stays disabled until the user
 * explicitly picks an option (`selectedOptionId !== null`).
 */
export function L2DecisionCard(props: L2DecisionCardProps) {
  const detailMode = () => props.detailMode === true;
  const isResolved = () => props.card.resolvedOptionId !== null;
  const isBlocked = () => props.card.tone === "blocked";
  const isSynced = () => (props.synced ?? props.card.synced) === true;
  const displayText = (text: string) => (detailMode() ? stripMstarIntentBlock(text) : bossProse(text));
  const resolvedSyncText = () => {
    if (!detailMode()) {
      return isSynced()
        ? "已记录你的拍板，团队会按此继续。"
        : "本次选择已记录在当前会话。";
    }
    if (isSynced()) return "已记录至 owner-decisions.md，与浏览器 MStar View 同步。";
    const note = props.syncNote ?? props.card.syncNote;
    return note != null && note.trim().length > 0 ? note : DEFAULT_DISCONNECTED_SYNC_NOTE;
  };
  const pickedLabel = () => {
    const id = props.card.resolvedOptionId;
    if (id === null) return "";
    return props.card.options.find((opt) => opt.id === id)?.label ?? id;
  };
  const cardBorderClass = () => {
    if (isResolved()) return "border-positive";
    return isBlocked() ? "border-danger" : "border-warn";
  };
  const pillClass = () => {
    if (isResolved()) return "border-positive bg-surface";
    return isBlocked() ? "border-danger bg-surface" : "border-warn bg-surface";
  };
  const pillTextClass = () => {
    if (isResolved()) return "text-positive";
    return isBlocked() ? "text-danger" : "text-warn";
  };
  const cardWithExtras = () =>
    props.card as L2DecisionCardItem & { readonly bundleId?: string; readonly prRef?: string };
  const confirm = () => {
    if (isResolved() || props.card.selectedOptionId === null) return;
    props.onConfirm(props.card.id);
    props.onConfirmFocus?.();
  };
  const retry = () => {
    (props.onRetryL2 ?? props.onConfirm)(props.card.id);
  };
  const renderFeedback = (fb: L2DeliveryFeedback) => {
    const toneText = fb.state === "delivered" ? "text-positive" : fb.state === "deferred" ? "text-warn" : "text-danger";
    return (
      <View
        testID={`l2-feedback-${props.card.id}`}
        class={`gap-1.5 rounded-(--radius-sm) px-2.5 py-2 ${fb.state === "failed" ? "bg-surface" : fb.state === "delivered" ? "bg-surface" : "bg-surface-raised"}`}
      >
        <Text testID={`l2-feedback-text-${props.card.id}`} class={`text-(length:--text-label) font-semibold ${toneText}`}>
          {fb.text}
        </Text>
        {fb.warning !== undefined ? (
          <Text testID={`l2-feedback-warning-${props.card.id}`} class="text-(length:--text-label) text-warn">
            {displayText(fb.warning)}
          </Text>
        ) : null}
        {detailMode() && fb.code !== undefined ? (
          <Text class="text-(length:--text-label) text-ink-faint">{fb.code}</Text>
        ) : null}
        {fb.retryable && (isResolved() || fb.state === "deferred") ? (
          <Button
            testID={`l2-retry-${props.card.id}`}
            onPress={retry}
            class={`self-start min-h-8 items-center justify-center rounded-(--radius-sm) border border-accent bg-surface px-3 py-1 ${focusRing}`}
          >
            <Text class="text-(length:--text-label) font-semibold text-accent">重试发送</Text>
          </Button>
        ) : null}
      </View>
    );
  };

  return (
    <View
      ref={(node: ViewRef) => props.cardRef?.(node)}
      testID={`l2-card-${props.card.id}`}
      class={`gap-2.5 rounded-(--radius-md) border bg-surface-raised p-3 ${cardBorderClass()} ${
        props.highlighted ? "ring-2 ring-focus" : ""
      }`}
    >
      <View class="flex-row items-center justify-between gap-2">
        <View class={`rounded-(--radius-full) border px-2 py-0.5 ${pillClass()}`}>
          <Text class={`text-(length:--text-label) font-semibold ${pillTextClass()}`}>
            {isResolved() ? (
              <>
                <DecorativeGlyph glyph="✓" />
                {" 已记录拍板"}
              </>
            ) : detailMode() ? (
              displayText(props.card.badge)
            ) : isBlocked() ? (
              "卡住了"
            ) : (
              "等你拿主意"
            )}
          </Text>
        </View>
        {!props.compact && props.onJumpNode ? (
          <Button
            testID={`l2-jump-${props.card.id}`}
            onPress={() => props.onJumpNode?.(props.card.nodeId)}
            class={`min-h-7 items-center justify-center rounded-(--radius-sm) border border-edge bg-surface px-2 py-0.5 ${focusRing}`}
          >
            <Text class="text-(length:--text-label) text-ink-dim">查看简报</Text>
          </Button>
        ) : null}
      </View>

      <Text class="text-(length:--text-copy) font-semibold text-ink">
        {displayText(props.card.title)}
      </Text>

      <View class="gap-1 rounded-(--radius-sm) bg-surface p-2">
        <SpecRow label="动作" value={displayText(props.card.action)} />
        <SpecRow label="目标" value={displayText(props.card.target)} />
        <SpecRow label="范围" value={displayText(props.card.scope)} />
        <SpecRow label="风险" value={displayText(props.card.risk)} />
        <SpecRow label="可逆替代" value={displayText(props.card.reversible)} />
        {detailMode() ? (
          <>
            {props.card.rawReason ? <SpecRow label="原始原因" value={props.card.rawReason} /> : null}
            {cardWithExtras().bundleId || props.card.bundle ? (
              <SpecRow label="bundleId" value={cardWithExtras().bundleId ?? props.card.bundle ?? ""} />
            ) : null}
            {cardWithExtras().prRef ? <SpecRow label="prRef" value={cardWithExtras().prRef!} /> : null}
            {props.card.decisionKey !== undefined ? (
              <SpecRow label="key" value={props.card.decisionKey} />
            ) : null}
            {props.card.revision !== undefined ? (
              <SpecRow label="rev" value={String(props.card.revision)} />
            ) : null}
          </>
        ) : null}
      </View>

      {isResolved() ? (
        <View
          testID={`l2-record-${props.card.id}`}
          class="gap-1 rounded-(--radius-sm) bg-surface px-3 py-2"
        >
          <Text class="text-(length:--text-label) font-semibold text-positive">
            {`决策记录（${props.card.resolvedAt ?? "已记录"}）：已选「${pickedLabel()}」`}
          </Text>
          {props.card.deliveryFeedback ? (
            renderFeedback(props.card.deliveryFeedback)
          ) : (
            <Text class="text-(length:--text-label) text-ink-dim">
              {resolvedSyncText()}
            </Text>
          )}
        </View>
      ) : (
        <View class="gap-2">
          <View
            testID={`l2-options-${props.card.id}`}
            role="radiogroup"
            accessibilityLabel={displayText(props.card.title)}
            class="gap-1.5"
          >
            {props.card.options.map((opt) => {
              const picked = () => props.card.selectedOptionId === opt.id;
              return (
                <Button
                  testID={`l2-option-${props.card.id}-${opt.id}`}
                  role="radio"
                  accessibilityState={{ checked: picked() }}
                  onPress={() => props.onSelectOption(props.card.id, opt.id)}
                  class={`w-full flex-row items-start gap-2 rounded-(--radius-sm) border px-2.5 py-2 text-left hover:bg-surface-hover ${focusRing} ${
                    picked() ? "border-accent bg-bubble" : "border-edge bg-surface"
                  }`}
                >
                  <View
                    class={`mt-1 h-3 w-3 shrink-0 rounded-(--radius-full) border ${
                      picked() ? "border-accent bg-accent" : "border-edge-strong bg-surface-raised"
                    }`}
                  />
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="text-(length:--text-label) font-semibold text-ink">
                      {displayText(opt.label)}
                    </Text>
                    <Text class="text-(length:--text-label) text-ink-faint">
                      {displayText(opt.detail)}
                    </Text>
                  </View>
                </Button>
              );
            })}
          </View>

          {props.card.deliveryFeedback ? renderFeedback(props.card.deliveryFeedback) : null}
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-(length:--text-label) text-ink-faint">等待选择</Text>
            <View class="flex-row items-center gap-2">
              {props.card.deliveryFeedback?.retryable ? (
                <Button
                  testID={`l2-retry-${props.card.id}`}
                  onPress={retry}
                  class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface px-3 py-1 ${focusRing}`}
                >
                  <Text class="text-(length:--text-label) font-semibold text-ink">重试</Text>
                </Button>
              ) : null}
              <Button
                testID={`l2-confirm-${props.card.id}`}
                disabled={props.card.selectedOptionId === null}
                onPress={confirm}
                class={`min-h-8 items-center justify-center rounded-(--radius-sm) bg-accent px-3 py-1 disabled:opacity-40 ${focusRing}`}
              >
                <Text class="text-(length:--text-label) font-semibold text-primary-ink">
                  确认拍板
                </Text>
              </Button>
            </View>
          </View>
        </View>
      )}
    </View>
  );
}
