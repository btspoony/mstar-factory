import { Text, View, keymap, type KeyEvent } from "nsh";
import { Button } from "nsh/base";
import {
  decisionStage,
  isAcknowledged,
  readOnlyReason,
  readOnlyReasonText,
  refusalReason,
  resolvedOptionId,
  selectedOptionId,
  type ForemanDecision,
  type ForemanDecisionOption,
  type ForemanFactory,
  type ForemanState,
  type ReadOnlyReason,
} from "../foreman-presentation";

// Adapted from DesignMe Soft decision prompt, pinned at commit
// 4af23ba27e97c8df09dd8acde2e8dd5f71e11771 (components/decision-prompt.md).
// Factory decisions: one contextual question per turn instead of a wizard; an
// explicit selection is required (no default), one confirmation answers it, and
// acknowledged, answered (pending receipt) and resolved stay distinct. Number
// keys 1-9 and the arrow keys move the same explicit selection.

export interface SoftDecisionPromptProps {
  readonly state: ForemanState;
  readonly factory: ForemanFactory;
  readonly onSelectOption: (optionId: string) => void;
  readonly onAcknowledge: () => void;
  readonly onConfirm: () => void;
}

const REFUSAL_RETENTION = "选择已保留，请手动重试；不会自动重发。";

export function SoftDecisionPrompt(props: SoftDecisionPromptProps) {
  const stage = () => decisionStage(props.state, props.factory.factoryId);
  const reason = () => readOnlyReason(props.factory);
  const locked = () => stage() === "answered" || stage() === "resolved";
  const disabled = () => locked() || reason() !== null;
  const decision = () => props.factory.decision;
  const chosen = () => {
    const picked = selectedOptionId(props.state, props.factory.factoryId);
    return decision()?.options.find((option) => option.optionId === picked) ?? null;
  };
  const resolved = () => {
    const picked = resolvedOptionId(props.state, props.factory.factoryId);
    return decision()?.options.find((option) => option.optionId === picked) ?? null;
  };

  const move = (delta: number) => {
    const current = decision();
    if (current === null || disabled()) return;
    const index = current.options.findIndex(
      (option) => option.optionId === selectedOptionId(props.state, props.factory.factoryId),
    );
    const next = index < 0 ? 0 : (index + delta + current.options.length) % current.options.length;
    props.onSelectOption(current.options[next].optionId);
  };

  const pick = (index: number) => {
    const current = decision();
    if (current === null || disabled()) return;
    const option = current.options[index];
    if (option !== undefined) props.onSelectOption(option.optionId);
  };

  const key = (event: KeyEvent) => {
    if (event.defaultPrevented || disabled()) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      move(event.key === "ArrowDown" ? 1 : -1);
      return;
    }
    const picked = Number(event.key);
    if (Number.isInteger(picked) && picked >= 1 && picked <= 9) pick(picked - 1);
  };

  // Native buttons keep Return and Space; the upstream number/arrow keys are
  // bound here and stay out of text inputs, including IME composition.
  const bindings: Record<string, () => void> = {
    up: () => move(-1),
    down: () => move(1),
  };
  for (let index = 0; index < 9; index += 1) bindings[String(index + 1)] = () => pick(index);
  keymap.bind(bindings, { when: "notEditing" });

  return (
    <View
      testID="decision-prompt"
      focusable
      onKeyDown={key}
      class="gap-2 rounded-(--radius-md) border border-edge bg-surface-raised p-3 focus-visible:ring-2 focus-visible:ring-focus"
    >
      {decision() === null ? null : stage() === "answered" ? (
        <View testID="decision-state" class="gap-1">
          <Text class="text-(length:--text-copy) font-semibold text-warn">
            已回复 · 等待 Foreman 确认
          </Text>
          <Text class="text-(length:--text-label) text-ink-dim">
            {`你的选择:${chosen()?.label ?? ""}。尚未收到处理结果。`}
          </Text>
        </View>
      ) : stage() === "resolved" ? (
        <View testID="decision-state" class="gap-1">
          <Text class="text-(length:--text-copy) font-semibold text-positive">
            Foreman 已确认
          </Text>
          <Text class="text-(length:--text-label) text-ink-dim">
            {`已记录「${resolved()?.label ?? ""}」。`}
          </Text>
        </View>
      ) : (
        <Body
          decision={decision()!}
          selected={selectedOptionId(props.state, props.factory.factoryId)}
          disabled={disabled()}
          acknowledged={isAcknowledged(props.state, props.factory.factoryId)}
          refusal={stage() === "refused" ? (refusalReason(props.state, props.factory.factoryId) ?? "未知原因") : null}
          reason={reason()}
          onSelectOption={props.onSelectOption}
          onAcknowledge={props.onAcknowledge}
          onConfirm={props.onConfirm}
        />
      )}
    </View>
  );
}

interface BodyProps {
  readonly decision: ForemanDecision;
  readonly selected: string | null;
  readonly disabled: boolean;
  readonly acknowledged: boolean;
  readonly refusal: string | null;
  readonly reason: ReadOnlyReason | null;
  readonly onSelectOption: (optionId: string) => void;
  readonly onAcknowledge: () => void;
  readonly onConfirm: () => void;
}

function Body(props: BodyProps) {
  return (
    <>
      <Text testID="decision-question" role="header" class="text-(length:--text-heading) font-semibold text-ink">
        {props.decision.question}
      </Text>
      <View role="radiogroup" accessibilityLabel={props.decision.question} class="flex-row gap-2">
        {props.decision.options.slice(0, 9).map((option, index) => (
          <Option
            option={option}
            index={index}
            selected={props.selected === option.optionId}
            disabled={props.disabled}
            onSelect={props.onSelectOption}
          />
        ))}
      </View>
      {props.reason !== null ? (
        <Text testID="decision-readonly" class="text-(length:--text-label) text-warn">
          {readOnlyReasonText(props.reason)}
        </Text>
      ) : null}
      {props.refusal !== null ? (
        <Text testID="decision-refusal" class="text-(length:--text-label) text-warn">
          {`发送被拒绝:${props.refusal}。${REFUSAL_RETENTION}`}
        </Text>
      ) : null}
      <View class="flex-row items-center justify-between gap-2">
        <Text
          testID={props.acknowledged ? "decision-ack-record" : undefined}
          class="text-(length:--text-label) text-ink-faint"
        >
          {props.acknowledged
            ? "已记录知悉，仍待你的决定；没有发送回复。"
            : "选择后需要确认才会回复。"}
        </Text>
        <View class="flex-row items-center gap-2">
          <Button
            testID="decision-ack"
            disabled={props.disabled || props.acknowledged}
            onPress={props.onAcknowledge}
            class="min-h-9 rounded-(--radius-sm) border border-edge-strong px-2 py-1 focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-40"
          >
            <Text class="text-(length:--text-label) text-ink-dim">
              {props.acknowledged ? "已知悉 · 仍待决定" : "已知悉，稍后决定"}
            </Text>
          </Button>
          <Button
            testID="decision-confirm"
            disabled={props.disabled || props.selected === null}
            onPress={props.onConfirm}
            class="min-h-9 rounded-(--radius-sm) bg-accent px-3 py-1 focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-40"
          >
            <Text class="text-(length:--text-copy) font-semibold text-primary-ink">
              确认并回复
            </Text>
          </Button>
        </View>
      </View>
    </>
  );
}

interface OptionProps {
  readonly option: ForemanDecisionOption;
  readonly index: number;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly onSelect: (optionId: string) => void;
}

function Option(props: OptionProps) {
  return (
    <Button
      testID={`decision-option-${props.option.optionId}`}
      role="radio"
      accessibilityState={{ checked: props.selected, disabled: props.disabled }}
      disabled={props.disabled}
      onPress={() => props.onSelect(props.option.optionId)}
      class={`min-h-11 flex-1 flex-col items-start gap-0.5 rounded-(--radius-sm) border px-2 py-2 focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-40 ${
        props.selected ? "border-accent bg-bubble" : "border-edge"
      }`}
    >
      <View class="flex-row items-center gap-1">
        <Text class="text-(length:--text-label) text-ink-faint">{String(props.index + 1)}</Text>
        <Text class="text-(length:--text-copy) font-semibold text-ink">{props.option.label}</Text>
        {props.option.recommended ? (
          <Text class="text-(length:--text-label) text-accent">建议</Text>
        ) : null}
      </View>
      {props.option.hint !== undefined ? (
        <Text class="text-(length:--text-label) text-ink-faint">{props.option.hint}</Text>
      ) : null}
    </Button>
  );
}
