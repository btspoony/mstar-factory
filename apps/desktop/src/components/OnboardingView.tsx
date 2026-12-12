import { Scroll, Text, View, announce, effect, reduceMotion, signal } from "nsh";
import { Button, Collapsible, Progress } from "nsh/base";
import { FactoryScene } from "./FactoryScene";
import type { OnboardingFlow, OnboardingStage } from "../onboarding-flow";

const STAGES: readonly { readonly index: OnboardingStage; readonly label: string }[] = [
  { index: 0, label: "环境" },
  { index: 1, label: "账号" },
  { index: 2, label: "完成" },
];

export interface OnboardingViewProps {
  readonly flow: OnboardingFlow;
}

/** The r3 three-stage journey: one heading, one explanation and one primary action
 * per state (plus 停止检查 while a bounded check is running). */
export function OnboardingView(props: OnboardingViewProps) {
  const vm = signal(props.flow.state());
  const disclosureOpen = signal(vm().disclosure.defaultOpen);
  effect(() => {
    const flow = props.flow;
    const initial = flow.state();
    disclosureOpen.set(initial.disclosure.defaultOpen);
    vm.set(initial);
    return flow.subscribe(() => {
      const next = flow.state();
      if (next.scene !== vm().scene) {
        disclosureOpen.set(next.disclosure.defaultOpen);
        announce(`${STAGES[next.stage].label}：${next.title}`);
      }
      vm.set(next);
    });
  });

  const current = () => vm();
  return (
    <View testID="onboarding" class="gap-3 font-sans">
      <FactoryScene stage={current().stage} lit={current().litFactory} />
      <View class="flex-row items-center gap-4" accessibilityLabel="设置步骤" testID="onboarding-stages">
        {STAGES.map((item, position) => {
          const active = current().stage === item.index;
          const done = current().stage > item.index;
          return (
            <View class="flex-row items-center gap-2">
              {position > 0 ? <View class="h-px w-6 bg-edge" /> : null}
              <View
                accessibilityLabel={`第 ${item.index + 1} 步 ${item.label}`}
                accessibilityState={{ selected: active }}
                class={`h-5 w-5 items-center justify-center rounded-(--radius-full) ${active || done ? "bg-accent" : "border border-edge-strong"}`}
              >
                <Text class={`text-(length:--text-label) font-semibold ${active || done ? "text-surface" : "text-ink-dim"}`}>
                  {done ? "✓" : String(item.index + 1)}
                </Text>
              </View>
              <Text class={`text-(length:--text-label) ${active ? "font-semibold text-ink" : "text-ink-dim"}`}>
                {item.label}
              </Text>
            </View>
          );
        })}
      </View>
      <View class="gap-1" aria-live="polite">
        <Text testID="onboarding-title" class="text-(length:--text-heading) font-semibold text-ink">
          {current().title}
        </Text>
        <Text testID="onboarding-hint" class="text-(length:--text-copy) text-ink-dim">
          {current().hint}
        </Text>
      </View>
      {current().needsAttention ? (
        <Text testID="onboarding-attention" class="text-(length:--text-label) font-semibold text-warn">
          需要处理
        </Text>
      ) : null}
      {current().busy ? (
        <Progress
          testID="onboarding-progress"
          indeterminate
          accessibilityLabel="正在处理"
          class="w-full"
          trackClass="h-1.5 rounded-(--radius-full) bg-bubble"
          indicatorClass="h-1.5 w-1/3 rounded-(--radius-full) bg-accent"
        />
      ) : null}
      <Collapsible
        open={disclosureOpen()}
        reveal={!reduceMotion()}
        class="gap-1"
        content={
          <Scroll class="max-h-28" contentClass="gap-2 border-l-2 border-edge-strong pl-3 pr-2 py-1">
            {current().disclosure.items.map((item) => (
              <View class="gap-0.5">
                <Text class="text-(length:--text-label) font-semibold text-ink">{item.term}</Text>
                <Text class="text-(length:--text-label) text-ink-dim">{item.detail}</Text>
              </View>
            ))}
          </Scroll>
        }
      >
        <Button
          testID="onboarding-disclosure"
          accessibilityLabel={current().disclosure.summary}
          expanded={disclosureOpen()}
          onPress={() => disclosureOpen.set(!disclosureOpen())}
          class="min-h-9 self-start rounded-(--radius-sm) px-1 focus-visible:ring-2 focus-visible:ring-accent"
        >
          <Text class="text-(length:--text-label) text-ink-dim">
            {`${disclosureOpen() ? "▾" : "▸"} ${current().disclosure.summary}`}
          </Text>
        </Button>
      </Collapsible>
      <View class="flex-row items-center gap-3 pt-1">
        {(() => {
          const action = current().primaryAction;
          return action ? (
            <Button
              testID="onboarding-primary"
              accessibilityLabel={action.label}
              onPress={action.run}
              class="min-h-11 flex-1 items-center justify-center rounded-(--radius-sm) bg-accent px-4 py-2 focus-visible:ring-2 focus-visible:ring-accent"
            >
              <Text class="text-(length:--text-copy) font-semibold text-surface">{action.label}</Text>
            </Button>
          ) : null;
        })()}
        {(() => {
          const action = current().secondaryAction;
          return action ? (
            <Button
              testID="onboarding-stop"
              accessibilityLabel={action.label}
              onPress={action.run}
              class="min-h-11 flex-1 items-center justify-center rounded-(--radius-sm) border border-edge px-4 py-2 focus-visible:ring-2 focus-visible:ring-accent"
            >
              <Text class="text-(length:--text-copy) text-ink">{action.label}</Text>
            </Button>
          ) : null;
        })()}
      </View>
    </View>
  );
}
