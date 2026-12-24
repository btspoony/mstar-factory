import {
  Clipboard,
  Scroll,
  Text,
  View,
  announce,
  effect,
  signal,
} from "nsh";
import { Button } from "nsh/base";
import { FactoryScene } from "./FactoryScene";
import type {
  EngineChoiceState,
  EngineFlow,
  EngineViewModel,
  FactoryGuide,
  FactoryGuideStep,
  OnboardingStage,
} from "../engine-flow";
import {
  COPIED_LABEL,
  COPY_COMMAND_ACCESSIBLE_LABEL,
  COPY_COMMAND_LABEL,
  COPY_FAILED_LABEL,
  COPY_UNCONFIRMED_LABEL,
  copyGuideCommand,
  type GuideCopyResult,
} from "../guide-copy";

/** Onboarding-scoped surface classes: the approved r3 dark panel, kept out of
 * the conversation-token files the design contract checks. */
export const ONBOARDING_PANEL = "bg-[#0c131f]";
export const ONBOARDING_FOCUS = "focus-visible:ring-2 focus-visible:ring-[#ffcb91]";

const STAGES: readonly { readonly index: 0 | 1; readonly label: string }[] = [
  { index: 0, label: "选择驱动引擎" },
  { index: 1, label: "就绪" },
];

const ENGINE_PILL: Readonly<
  Record<EngineChoiceState, { readonly glyph: string; readonly box: string; readonly text: string }>
> = {
  ready: { glyph: "✓", box: "border-[#90e1c5] bg-[#1a2e2b]", text: "text-[#90e1c5]" },
  pending: { glyph: "○", box: "border-[#5e6c83] bg-[#1a2230]", text: "text-[#99a7be]" },
  checking: { glyph: "…", box: "border-[#92ceff] bg-[#223950]", text: "text-[#92ceff]" },
  auth_unavailable: { glyph: "!", box: "border-[#ffcb93] bg-[#423426]", text: "text-[#ffcb93]" },
  untrusted: { glyph: "■", box: "border-[#ff9c9c] bg-[#33272b]", text: "text-[#ff9c9c]" },
  probe_failed: { glyph: "×", box: "border-[#ff9c9c] bg-[#33272b]", text: "text-[#ff9c9c]" },
};

const COPY_ALERT: Readonly<Partial<Record<GuideCopyResult, string>>> = {
  unconfirmed: COPY_UNCONFIRMED_LABEL,
  failed: COPY_FAILED_LABEL,
};

function stepOf(stage: OnboardingStage): 0 | 1 {
  return stage === 0 ? 0 : 1;
}

interface OnboardingViewProps {
  readonly flow: EngineFlow;
  /** The intrinsic height of the journey (body plus the fixed action bar). */
  readonly onMeasureContent?: (height: number) => void;
}

/** The guided first-run surface: a two-step selection flow that lists every discovered
 * driving engine with its own state, keeps recovery inline, and shows curated engines
 * with the expandable full supported list when nothing is installed. */
export function OnboardingView(props: OnboardingViewProps) {
  const vm = signal<EngineViewModel>(props.flow.state());
  const catalogOpen = signal(false);
  const copyFeedback = signal<{ attempt: number; key: string; result: GuideCopyResult } | null>(null);
  const bodyHeight = signal(0);
  const actionsHeight = signal(0);

  // The current check attempt: a new bounded check starts one, and a copy reply that
  // belongs to an older attempt is dropped instead of shown.
  let attempt = 0;
  let busy = false;
  let lastStage: OnboardingStage | null = null;
  let guideTitle: string | null = null;
  const choiceStates = new Map<string, EngineChoiceState>();

  const apply = (next: EngineViewModel) => {
    const nextBusy = next.busy || (next.guide?.action?.busy ?? false);
    if (nextBusy && !busy) {
      attempt += 1;
      copyFeedback.set(null);
    }
    busy = nextBusy;
    const title = next.guide?.title ?? null;
    if (title !== guideTitle) {
      guideTitle = title;
      copyFeedback.set(null);
    }
    if (next.stage !== lastStage) {
      lastStage = next.stage;
      const step = STAGES[stepOf(next.stage)];
      announce(`${step.label}：${next.title}`);
    }
    for (const choice of next.choices) {
      const previous = choiceStates.get(choice.id);
      choiceStates.set(choice.id, choice.state);
      if (previous !== undefined && previous !== choice.state) {
        announce(`${choice.label}：${choice.status}`);
      }
    }
    if (next.primaryAction === null && next.secondaryAction === null) actionsHeight.set(0);
    vm.set(next);
  };

  effect(() => {
    const flow = props.flow;
    apply(flow.state());
    return flow.subscribe(() => apply(flow.state()));
  });

  // The window follows the whole journey: the measured body plus the fixed action bar.
  effect(() => {
    const height = bodyHeight() + actionsHeight();
    if (height > 0) props.onMeasureContent?.(height);
  });

  const current = () => vm();

  const feedbackOf = (index: number, command: string): GuideCopyResult | null => {
    const feedback = copyFeedback();
    if (feedback === null || feedback.attempt !== attempt) return null;
    return feedback.key === `${index}:${command}` ? feedback.result : null;
  };

  const copy = (step: FactoryGuideStep, index: number) => {
    const command = step.command;
    if (command === undefined || command.length === 0) return;
    const at = attempt;
    const key = `${index}:${command}`;
    void copyGuideCommand(step, Clipboard).then((result) => {
      if (at !== attempt || result === "missing") return;
      const guide = current().guide;
      const shown =
        guide !== null && guide.steps.some((item, position) => position === index && item.command === command);
      // The feedback belongs to the attempt that showed this exact command; anything else is late.
      if (shown) {
        copyFeedback.set({ attempt: at, key, result });
        if (result === "copied") announce(COPIED_LABEL);
      }
    });
  };

  const guideBody = (guide: FactoryGuide) => (
    <View
      testID="onboarding-guide"
      class="gap-1.5 rounded-[14px] border border-[#2e323b] bg-[#1a2230] px-3.5 py-2.5"
    >
      <Text class="text-[14px] font-semibold text-[#f4f7fb]">{guide.title}</Text>
      {guide.steps.map((step, index) => {
        const feedback = step.command === undefined ? null : feedbackOf(index, step.command);
        const alert = feedback === null ? undefined : COPY_ALERT[feedback];
        return (
          <View class="gap-1" testID={`guide-step-${index}`}>
            <Text class="text-[13px] leading-[1.5] text-[#d5dfec]">{`${index + 1}. ${step.detail}`}</Text>
            {step.command === undefined ? null : (
              <View class="gap-1">
                <View class="flex-row items-center gap-2 rounded-[10px] border border-[#2e323b] bg-[#111621] px-3 py-1.5">
                  <View selectable class="flex-1">
                    <Text testID={`guide-command-${index}`} class="font-mono text-[13px] text-[#e6effb]">
                      {step.command}
                    </Text>
                  </View>
                  <Button
                    testID={`guide-copy-${index}`}
                    hitSlop={5}
                    accessibilityLabel={COPY_COMMAND_ACCESSIBLE_LABEL}
                    onPress={() => copy(step, index)}
                    class={`min-h-[34px] items-center justify-center rounded-[10px] px-2.5 py-1 ${ONBOARDING_FOCUS}`}
                  >
                    <Text class={`text-[13px] ${feedback === "copied" ? "text-[#90e1c5]" : "text-[#a9d5ff]"}`}>
                      {feedback === "copied" ? COPIED_LABEL : COPY_COMMAND_LABEL}
                    </Text>
                  </Button>
                </View>
                {alert === undefined ? null : (
                  <Text
                    testID={`guide-copy-feedback-${index}`}
                    accessibilityLiveRegion="polite"
                    class={`text-[13px] ${feedback === "failed" ? "text-[#ff9c9c]" : "text-[#ffcb93]"}`}
                  >
                    {alert}
                  </Text>
                )}
              </View>
            )}
          </View>
        );
      })}
      {guide.action === undefined ? null : (
        <View class="gap-1 pt-0.5">
          <Button
            testID="guide-action"
            accessibilityLabel={guide.action.label}
            disabled={guide.action.busy}
            busy={guide.action.busy}
            onPress={guide.action.run}
            class={`min-h-[44px] self-start items-center justify-center rounded-[12px] bg-[#a9d5ff] px-4 py-2 disabled:opacity-40 ${ONBOARDING_FOCUS}`}
          >
            <Text class="text-[14px] font-semibold text-[#11243d]">
              {guide.action.busy ? "正在处理…" : guide.action.label}
            </Text>
          </Button>
          {guide.action.failure === null ? null : (
            <Text testID="guide-action-failure" class="text-[13px] text-[#ff9c9c]">
              {guide.action.failure}
            </Text>
          )}
        </View>
      )}
    </View>
  );

  return (
    <View testID="onboarding" class={`h-full flex-col font-sans ${ONBOARDING_PANEL}`}>
      <Scroll testID="onboarding-scroll" class="flex-1" contentClass="gap-1.5">
        <View class="gap-1.5" onLayout={(event) => bodyHeight.set(event.bounds.size.height)}>
          <FactoryScene stage={current().stage} lit={current().litFactory} />
          <View class="gap-1.5 px-[28px] pb-[4px]">
            <View class="flex-row items-center gap-5" accessibilityLabel="设置步骤" testID="onboarding-stages">
              {STAGES.map((item, position) => {
                const active = stepOf(current().stage) === item.index;
                const done = stepOf(current().stage) > item.index;
                return (
                  <View class="flex-row items-center gap-2">
                    {position > 0 ? <View class="h-px w-[30px] bg-edge" /> : null}
                    <View
                      testID={`onboarding-step-${item.index}`}
                      accessibilityLabel={`第 ${item.index + 1} 步 ${item.label}`}
                      accessibilityState={{ selected: active, current: active ? "step" : false }}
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
            <Text testID="onboarding-title" class="text-[26px] font-semibold leading-[1.3] text-[#f4f7fb]">
              {current().title}
            </Text>
            {current().busy ? (
              <View
                testID="scanning-row"
                class="min-h-[48px] flex-row items-center gap-3 rounded-[12px] border border-[#2e323b] bg-[#111621] px-3.5 py-2.5"
              >
                <View class="h-[23px] w-[23px] items-center justify-center rounded-full bg-[#223950]">
                  <Text class="text-[14px] font-semibold text-[#92ceff]">…</Text>
                </View>
                <Text class="text-[15px] text-[#d5dfec]">正在读取本机已安装的驱动引擎…</Text>
              </View>
            ) : null}
            {!current().busy && current().choices.length > 0 ? (
              <View
                testID="engine-list"
                role="listbox"
                accessibilityLabel="本机已发现的驱动引擎"
                class="gap-2"
              >
                {current().choices.map((choice) => {
                  const pill = ENGINE_PILL[choice.state];
                  return (
                    <Button
                      testID={`engine-row-${choice.id}`}
                      role="option"
                      selected={choice.selected}
                      accessibilityLabel={`${choice.label}：${choice.status}`}
                      accessibilityState={{ selected: choice.selected }}
                      onPress={choice.select}
                      class={`min-h-[48px] w-full flex-row items-center gap-3 rounded-[12px] border px-3.5 py-2 ${
                        choice.selected
                          ? "border-[#a9d5ff] bg-[#223950]"
                          : "border-[#2e323b] bg-[#111621]"
                      } ${ONBOARDING_FOCUS}`}
                    >
                      <View
                        class={`h-[16px] w-[16px] items-center justify-center rounded-full border ${
                          choice.selected ? "border-[#a9d5ff] bg-[#a9d5ff]" : "border-[#5e6c83]"
                        }`}
                      >
                        {choice.selected ? <View class="h-[8px] w-[8px] rounded-full bg-[#11243d]" /> : null}
                      </View>
                      <Text class="flex-1 text-[16px] font-semibold text-[#f4f7fb]">{choice.label}</Text>
                      <View
                        testID={`engine-status-${choice.id}`}
                        class={`flex-row items-center gap-1 rounded-full border px-2 py-0.5 ${pill.box}`}
                      >
                        <Text class={`text-[12px] font-semibold ${pill.text}`}>{pill.glyph}</Text>
                        <Text class={`text-[12px] font-semibold ${pill.text}`}>{choice.status}</Text>
                      </View>
                    </Button>
                  );
                })}
              </View>
            ) : null}
            {!current().busy && current().empty ? (
              <View testID="curated-list" class="flex-row flex-wrap gap-2">
                {current().curated.map((item) => (
                  <View
                    testID={`curated-${item.id}`}
                    class="w-[320px] gap-1 rounded-[12px] border border-[#2e323b] bg-[#111621] px-3 py-2"
                  >
                    <Text class="text-[15px] font-semibold text-[#f4f7fb]">{item.label}</Text>
                    <Text class="text-[12.5px] leading-[1.45] text-[#b4bece]">{item.guidance}</Text>
                  </View>
                ))}
              </View>
            ) : null}
            {!current().busy ? (
              <View class="gap-1.5">
                <Button
                  testID="catalog-toggle"
                  expanded={catalogOpen()}
                  accessibilityLabel={`查看全部 26 个支持列表，${catalogOpen() ? "收起" : "展开"}`}
                  onPress={() => catalogOpen.set(!catalogOpen())}
                  class={`min-h-[36px] self-start flex-row items-center gap-1 rounded-[10px] px-2 py-1 ${ONBOARDING_FOCUS}`}
                >
                  <Text class="text-[13px] font-semibold text-[#a9d5ff]">查看全部 26 个支持列表</Text>
                  <Text class="text-[12px] text-[#a9d5ff]">{catalogOpen() ? "▴" : "▾"}</Text>
                </Button>
                {catalogOpen() ? (
                  <View
                    testID="catalog-list"
                    role="list"
                    accessibilityLabel="全部 26 个支持的驱动引擎"
                    class="gap-1 rounded-[12px] border border-[#2e323b] bg-[#111621] p-2"
                  >
                    {current().catalog.map((item) => (
                      <View
                        testID={`catalog-item-${item.id}`}
                        accessibilityLabel={`${item.label}，${item.transportLabel}`}
                        class="flex-row items-start gap-2 rounded-[8px] px-2 py-1"
                      >
                        <View class="flex-1 gap-0.5">
                          <Text class="text-[13.5px] font-semibold text-[#f4f7fb]">{item.label}</Text>
                          <Text class="text-[12px] leading-[1.4] text-[#99a7be]">{item.guidance}</Text>
                        </View>
                        <View class="rounded-full border border-[#454c5c] bg-[#202632] px-2 py-0.5">
                          <Text class="text-[11.5px] font-semibold text-[#bedaff]">{item.transportLabel}</Text>
                        </View>
                      </View>
                    ))}
                  </View>
                ) : null}
              </View>
            ) : null}
            {current().guide !== null ? guideBody(current().guide!) : null}
          </View>
        </View>
      </Scroll>
      {current().primaryAction || current().secondaryAction ? (
        <View
          testID="onboarding-actions"
          class="shrink-0 flex-row items-center justify-between gap-3 px-[30px] pt-1 pb-2"
          onLayout={(event) => actionsHeight.set(event.bounds.size.height)}
        >
          {(() => {
            const action = current().secondaryAction;
            return action ? (
              <Button
                testID={action.label === "停止检查" ? "onboarding-stop" : "onboarding-rescan"}
                accessibilityLabel={action.label}
                onPress={action.run}
                class={`min-h-[44px] items-center justify-center rounded-[12px] border border-[#454c5c] px-4 py-2 ${ONBOARDING_FOCUS}`}
              >
                <Text class="text-[15px] text-[#ced8e7]">{action.label}</Text>
              </Button>
            ) : (
              <View class="flex-1" />
            );
          })()}
          {(() => {
            const action = current().primaryAction;
            return action ? (
              <Button
                testID="onboarding-primary"
                accessibilityLabel={action.label}
                disabled={action.enabled === false}
                onPress={action.run}
                class={`min-h-[50px] min-w-[160px] items-center justify-center rounded-[12px] bg-[#a9d5ff] px-6 py-2 disabled:opacity-40 ${ONBOARDING_FOCUS}`}
              >
                <Text class="text-[16px] font-semibold text-[#11243d]">{action.label}</Text>
              </Button>
            ) : null;
          })()}
        </View>
      ) : null}
    </View>
  );
}
