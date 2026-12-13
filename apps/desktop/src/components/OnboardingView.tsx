import { Scroll, Text, View, announce, effect, reduceMotion, signal } from "nsh";
import { Button, Collapsible, Progress } from "nsh/base";
import { FactoryScene } from "./FactoryScene";
import type { OnboardingFlow, OnboardingStage } from "../onboarding-flow";

/** Onboarding-scoped surface classes: the approved r3 dark panel, kept out of
 * the conversation-token files the design contract checks. */
export const ONBOARDING_PANEL = "bg-[#0c131f]";
export const ONBOARDING_DIVIDER = "border-[#1f2533]";
export const ONBOARDING_BAR_TEXT = "text-[#b1bdcf]";
export const ONBOARDING_ACTION_TEXT = "text-[#ced8e7]";
export const ONBOARDING_FOCUS = "focus-visible:ring-2 focus-visible:ring-[#ffcb91]";

const STAGES: readonly { readonly index: OnboardingStage; readonly label: string }[] = [
  { index: 0, label: "环境" },
  { index: 1, label: "账号" },
  { index: 2, label: "完成" },
];

export interface OnboardingViewProps {
  readonly flow: OnboardingFlow;
}

/** The r3 three-stage journey: edge-to-edge art, one heading, one explanation and one
 * primary action per state (plus 停止检查 while a bounded check is running). */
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
    <View testID="onboarding" class={`h-full flex-col font-sans ${ONBOARDING_PANEL}`}>
      <Scroll class="flex-1" contentClass="gap-2">
        <FactoryScene stage={current().stage} lit={current().litFactory} />
        <View class="gap-2 px-[30px] pb-[4px]">
          <View class="flex-row items-center gap-5" accessibilityLabel="设置步骤" testID="onboarding-stages">
            {STAGES.map((item, position) => {
              const active = current().stage === item.index;
              const done = current().stage > item.index;
              return (
                <View class="flex-row items-center gap-2">
                  {position > 0 ? <View class="h-px w-[30px] bg-edge" /> : null}
                  <View
                    accessibilityLabel={`第 ${item.index + 1} 步 ${item.label}`}
                    accessibilityState={{ selected: active }}
                    class={`h-[21px] w-[21px] items-center justify-center rounded-full ${active || done ? "bg-[#a8d4ff]" : "border border-[#5e6c83]"}`}
                  >
                    <Text class={`text-[12px] font-semibold ${active || done ? "text-[#0b2644]" : "text-[#99a7be]"}`}>
                      {done ? "✓" : String(item.index + 1)}
                    </Text>
                  </View>
                  <Text
                    class={`text-[13px] ${active ? "font-semibold text-[#bedaff]" : done ? "text-[#bccbdf]" : "text-[#99a7be]"}`}
                  >
                    {item.label}
                  </Text>
                </View>
              );
            })}
          </View>
          <View class="gap-1">
            <Text testID="onboarding-title" class="text-[26px] font-semibold leading-[1.35] text-[#f4f7fb]">
              {current().title}
            </Text>
            <Text testID="onboarding-hint" class="text-[15px] leading-[1.65] text-[#b4bece]">
              {current().hint}
            </Text>
          </View>
          {current().needsAttention ? (
            <Text testID="onboarding-attention" class="text-[13px] font-semibold text-[#ffcb93]">
              需要处理
            </Text>
          ) : null}
          {current().busy ? (
            <Progress
              testID="onboarding-progress"
              indeterminate
              accessibilityLabel="正在处理"
              class="w-full"
              trackClass="h-1.5 rounded-full bg-[#26282e]"
              indicatorClass="h-1.5 w-1/3 rounded-full bg-[#92ceff]"
            />
          ) : null}
          <Collapsible
            open={disclosureOpen()}
            reveal={!reduceMotion()}
            class="gap-1"
            content={
              <Scroll class="max-h-32" contentClass="gap-2 border-l-2 border-[#445776] pl-3 pr-2 py-1">
                {current().disclosure.items.map((item) => (
                  <View class="gap-0.5">
                    <Text class="text-[13px] font-semibold text-[#f4f7fb]">{item.term}</Text>
                    <Text class="text-[13px] leading-[1.6] text-[#aab6ca]">{item.detail}</Text>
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
              class="min-h-[44px] self-start rounded-[12px] px-1 focus-visible:ring-2 focus-visible:ring-[#ffcb91]"
            >
              <Text class="text-[13px] text-[#b1bdcf]">
                {`${disclosureOpen() ? "▾" : "▸"} ${current().disclosure.summary}`}
              </Text>
            </Button>
          </Collapsible>
        </View>
      </Scroll>
      {current().primaryAction || current().secondaryAction ? (
        <View testID="onboarding-actions" class="shrink-0 flex-row items-center gap-3 px-[30px] pt-1 pb-2">
          {(() => {
            const action = current().primaryAction;
            return action ? (
              <Button
                testID="onboarding-primary"
                accessibilityLabel={action.label}
                onPress={action.run}
                class="min-h-[50px] flex-1 items-center justify-center rounded-[12px] bg-[#a9d5ff] px-4 py-2 focus-visible:ring-2 focus-visible:ring-[#ffcb91]"
              >
                <Text class="text-[16px] font-semibold text-[#11243d]">{action.label}</Text>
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
                class="min-h-[44px] flex-1 items-center justify-center rounded-[12px] px-4 py-2 focus-visible:ring-2 focus-visible:ring-[#ffcb91]"
              >
                <Text class="text-[15px] text-[#ced8e7]">{action.label}</Text>
              </Button>
            ) : null;
          })()}
        </View>
      ) : null}
    </View>
  );
}
