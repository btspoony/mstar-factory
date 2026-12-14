import {
  Clipboard,
  Scroll,
  Text,
  View,
  announce,
  createMotion,
  effect,
  keymap,
  reduceMotion,
  signal,
  type Motion,
  type ViewRef,
} from "nsh";
import { Button, Collapsible } from "nsh/base";
import { FactoryScene } from "./FactoryScene";
import type {
  EngineFlow,
  EngineViewModel,
  FactoryGuide,
  FactoryGuideStep,
  FactoryRowState,
} from "../engine-flow";
import type { OnboardingStage } from "../onboarding-flow";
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
export const ONBOARDING_DIVIDER = "border-[#1f2533]";
export const ONBOARDING_BAR_TEXT = "text-[#b1bdcf]";
export const ONBOARDING_ACTION_TEXT = "text-[#ced8e7]";
export const ONBOARDING_FOCUS = "focus-visible:ring-2 focus-visible:ring-[#ffcb91]";

const STAGES: readonly { readonly index: OnboardingStage; readonly label: string }[] = [
  { index: 0, label: "环境" },
  { index: 1, label: "账号" },
  { index: 2, label: "完成" },
];

/** Each row state has a glyph and an accessibility name, so it never depends on color alone. */
const MARK: Readonly<
  Record<FactoryRowState, { readonly glyph: string; readonly box: string; readonly text: string; readonly name: string }>
> = {
  waiting: { glyph: "○", box: "border border-[#5e6c83]", text: "text-[#99a7be]", name: "等待检查" },
  checking: { glyph: "…", box: "bg-[#223950]", text: "text-[#92ceff]", name: "正在检查" },
  verified: { glyph: "✓", box: "bg-[#90e1c5]", text: "text-[#113630]", name: "已通过" },
  attention: { glyph: "!", box: "bg-[#423426]", text: "text-[#ffcb93]", name: "需要处理" },
  stopped: { glyph: "■", box: "bg-[#33272b]", text: "text-[#ff9c9c]", name: "已停止" },
};

const STATUS_TEXT: Readonly<Record<FactoryRowState, string>> = {
  waiting: "text-[#99a7be]",
  checking: "text-[#92ceff]",
  verified: "text-[#90e1c5]",
  attention: "text-[#ffcb93]",
  stopped: "text-[#ff9c9c]",
};

const COPY_ALERT: Readonly<Partial<Record<GuideCopyResult, string>>> = {
  unconfirmed: COPY_UNCONFIRMED_LABEL,
  failed: COPY_FAILED_LABEL,
};

function accessibleRowStatus(row: { readonly state: FactoryRowState; readonly status: string }): string {
  const stateName = MARK[row.state].name;
  if (row.state === "verified") {
    return row.status ? `${stateName} ${row.status}` : stateName;
  }
  return row.status || stateName;
}

type Menu = "none" | "env" | "account";

export interface OnboardingViewProps {
  readonly flow: EngineFlow;
  /** The intrinsic height of the journey (body plus the fixed action bar). */
  readonly onMeasureContent?: (height: number) => void;
}

/** The guided first-run surface: one ordered row per requirement the active engine owns, the
 * active check animating in place into a real tick, and the first blocker's recovery path inline.
 * It renders whatever rows the selected engine publishes; nothing here knows Node or DSH. */
export function OnboardingView(props: OnboardingViewProps) {
  const vm = signal<EngineViewModel>(props.flow.state());
  const menu = signal<Menu>("none");
  const guideOpen = signal(true);
  const copyFeedback = signal<{ attempt: number; key: string; result: GuideCopyResult } | null>(null);
  const bodyHeight = signal(0);
  const actionsHeight = signal(0);

  // The current check attempt: a new bounded check or deliberate profile creation starts one,
  // and a copy reply that belongs to an older attempt is dropped instead of shown.
  let attempt = 0;
  let busy = false;
  let lastStage: OnboardingStage | null = null;
  let guideTitle: string | null = null;
  const states = new Map<string, FactoryRowState>();
  const motions = new Map<string, Motion>();
  let envTrigger: ViewRef | null = null;
  let accountTrigger: ViewRef | null = null;
  let activeOption: ViewRef | null = null;

  const motionOf = (id: string) => {
    let motion = motions.get(id);
    if (motion === undefined) {
      motion = createMotion();
      motions.set(id, motion);
    }
    return motion;
  };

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
      guideOpen.set(true);
      copyFeedback.set(null);
    }
    if (next.stage !== lastStage) {
      lastStage = next.stage;
      menu.set("none");
      announce(`${STAGES[next.stage].label}：${next.title}`);
    }
    for (const row of next.rows) {
      const previous = states.get(row.id);
      states.set(row.id, row.state);
      if (previous !== undefined && previous !== row.state) {
        if (row.state === "verified") void motionOf(row.id).play("popIn");
        if (row.state === "verified" || row.state === "attention") {
          announce(`${row.label}：${accessibleRowStatus(row)}`);
        }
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

  // Move keyboard focus into the opened selector and bind Escape for this window while open so
  // dismissal works whether the trigger was activated by pointer, keyboard or AX press.
  effect(() => {
    const open = menu();
    if (open === "none") {
      activeOption = null;
      return;
    }
    const trigger = open === "env" ? envTrigger : accountTrigger;
    queueMicrotask(() => {
      if (menu() !== open) return;
      (activeOption ?? trigger)?.focus();
    });
    return keymap.bind("escape", () => {
      if (menu() !== open) return;
      menu.set("none");
      trigger?.focus();
    });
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

  const toggleMenu = (kind: Exclude<Menu, "none">) => {
    const next = menu() === kind ? "none" : kind;
    menu.set(next);
    (kind === "env" ? envTrigger : accountTrigger)?.focus();
  };

  const dismissMenu = (event: { key: string }) => {
    if (event.key !== "Escape" && event.key !== "escape") return;
    const open = menu();
    if (open === "none") return;
    menu.set("none");
    (open === "env" ? envTrigger : accountTrigger)?.focus();
  };

  const chooseEngine = (id: string, kind: Exclude<Menu, "none">) => {
    props.flow.select(id);
    menu.set("none");
    apply(props.flow.state());
    (kind === "env" ? envTrigger : accountTrigger)?.focus();
  };

  const options = (view: EngineViewModel, kind: Exclude<Menu, "none">) => (
    <View
      testID={kind === "env" ? "engine-menu" : "engine-change-menu"}
      role="listbox"
      accessibilityLabel={kind === "env" ? "选择工厂引擎" : "更换工厂引擎"}
      class="gap-1 rounded-[14px] border border-[#454c5c] bg-[#202632] p-1"
    >
      {view.engines.map((engine, index) => {
        const selected = engine.id === view.engine.id;
        return (
          <Button
            testID={`${kind === "env" ? "engine-option" : "engine-change-option"}-${engine.id}`}
            ref={(node: ViewRef | null) => {
              if (selected || (index === 0 && activeOption === null)) activeOption = node;
            }}
            role="option"
            selected={selected}
            accessibilityLabel={engine.optionLabel}
            accessibilityState={{ selected }}
            onPress={() => chooseEngine(engine.id, kind)}
            class={`min-h-[40px] w-full flex-row items-center justify-between rounded-[10px] px-3 py-1.5 ${selected ? "bg-[#223950]" : ""} ${ONBOARDING_FOCUS}`}
          >
            <Text class={`text-[14px] ${selected ? "text-[#a9d5ff]" : "text-[#d5dfec]"}`}>{engine.optionLabel}</Text>
            {selected ? <Text class="text-[14px] font-semibold text-[#90e1c5]">✓</Text> : null}
          </Button>
        );
      })}
    </View>
  );

  const selector = (view: EngineViewModel, kind: Exclude<Menu, "none">) => {
    const open = menu() === kind;
    const trigger = (node: ViewRef | null) => {
      if (kind === "env") envTrigger = node;
      else accountTrigger = node;
    };
    if (kind === "env") {
      return (
        <View testID="engine-bar" class="flex-col gap-1" onKeyDown={dismissMenu}>
          <View class="flex-row items-center gap-2">
            <Text class="text-[13px] font-semibold text-[#99a7be]">工厂引擎</Text>
            <Button
              testID="engine-trigger"
              ref={trigger}
              hasPopup
              expanded={open}
              hitSlop={4}
              accessibilityLabel={`选择工厂引擎，当前 ${view.engine.optionLabel}`}
              onPress={() => toggleMenu("env")}
              class={`min-h-[36px] items-center justify-center rounded-[12px] border border-[#454c5c] bg-[#202632] px-3 py-1 ${ONBOARDING_FOCUS}`}
            >
              <Text class="text-[14px] text-[#f4f7fb]">{`${view.engine.label} ▾`}</Text>
            </Button>
          </View>
          {open ? options(view, kind) : null}
        </View>
      );
    }
    return (
      <View testID="account-engine" class="flex-col gap-1" onKeyDown={dismissMenu}>
        <View class="flex-row flex-wrap items-center gap-2">
          <Text class="text-[13px] font-semibold text-[#99a7be]">工厂引擎</Text>
          <Text testID="account-engine-name" class="flex-1 text-[14px] text-[#f4f7fb]">
            {view.engine.optionLabel}
          </Text>
          <Button
            testID="engine-change"
            ref={trigger}
            hasPopup
            expanded={open}
            hitSlop={4}
            accessibilityLabel={`更换工厂引擎，当前 ${view.engine.optionLabel}`}
            onPress={() => toggleMenu("account")}
            class={`min-h-[36px] items-center justify-center rounded-[12px] border border-[#454c5c] px-3 py-1 ${ONBOARDING_FOCUS}`}
          >
            <Text class="text-[13.5px] text-[#a9d5ff]">更换引擎</Text>
          </Button>
        </View>
        {open ? options(view, kind) : null}
      </View>
    );
  };

  const guideBody = (guide: FactoryGuide) => (
    <View
      testID="onboarding-guide"
      class="ml-[34px] gap-1.5 rounded-[14px] border border-[#2e323b] bg-[#1a2230] px-3.5 py-2.5"
    >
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
              {guide.action.busy ? "正在创建…" : guide.action.label}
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

  // Journey contract: a journey publishes at most one attention row, and the guide belongs to it.
  // The sign-in guide has no attention row and renders below the rows instead.
  const guideAtRow = (view: EngineViewModel) =>
    view.guide === null ? null : (view.rows.find((row) => row.state === "attention")?.id ?? null);

  return (
    <View testID="onboarding" class={`h-full flex-col font-sans ${ONBOARDING_PANEL}`}>
      <Scroll testID="onboarding-scroll" class="flex-1" contentClass="gap-1.5">
        <View class="gap-1.5" onLayout={(event) => bodyHeight.set(event.bounds.size.height)}>
          <FactoryScene stage={current().stage} lit={current().litFactory} />
          <View class="gap-1.5 px-[28px] pb-[4px]">
            <View class="flex-row items-center gap-5" accessibilityLabel="设置步骤" testID="onboarding-stages">
              {STAGES.map((item, position) => {
                const active = current().stage === item.index;
                const done = current().stage > item.index;
                return (
                  <View class="flex-row items-center gap-2">
                    {position > 0 ? <View class="h-px w-[30px] bg-edge" /> : null}
                    <View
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
            {current().stage === 0 ? selector(current(), "env") : null}
            {current().stage === 1 ? selector(current(), "account") : null}
            {(() => {
              const guide = current().guide;
              const at = guideAtRow(current());
              return (
                <View testID="onboarding-rows" role="list" accessibilityLabel="环境检查" class="gap-1">
                  {current().rows.map((row) => {
                    const state = MARK[row.state];
                    const owns = guide !== null && at === row.id;
                    const statusLabel = accessibleRowStatus(row);
                    const rowHeader = (
                      <View
                        testID={`row-${row.id}`}
                        accessibilityLabel={`${row.label} · ${row.purpose}：${statusLabel}`}
                        accessibilityState={{ busy: row.state === "checking" }}
                        class="min-h-[40px] flex-row items-center gap-3"
                      >
                        <View
                          style={motionOf(row.id).style}
                          accessibilityElementsHidden
                          class={`h-[23px] w-[23px] items-center justify-center rounded-full ${state.box}`}
                        >
                          <Text class={`text-[14px] font-semibold ${state.text}`}>{state.glyph}</Text>
                        </View>
                        <Text class="text-[16px] font-semibold text-[#f4f7fb]">{row.label}</Text>
                        <Text class="text-[14px] text-[#b4bece]">{`· ${row.purpose}`}</Text>
                        {owns ? (
                          <Button
                            testID="guide-toggle"
                            expanded={guideOpen()}
                            hitSlop={4}
                            accessibilityLabel={`${statusLabel}，${guideOpen() ? "收起" : "展开"}指引`}
                            onPress={() => guideOpen.set(!guideOpen())}
                            class={`ml-auto min-h-[36px] flex-row items-center justify-center gap-1 rounded-[10px] px-2 py-1 ${ONBOARDING_FOCUS}`}
                          >
                            <Text
                              testID={`row-status-${row.id}`}
                              accessibilityLiveRegion="polite"
                              class={`text-[14px] ${STATUS_TEXT[row.state]}`}
                            >
                              {row.status}
                            </Text>
                            <Text class={`text-[12px] ${STATUS_TEXT[row.state]}`}>
                              {guideOpen() ? "▴" : "▾"}
                            </Text>
                          </Button>
                        ) : row.status ? (
                          <Text
                            testID={`row-status-${row.id}`}
                            accessibilityLiveRegion="polite"
                            class={`ml-auto text-[14px] ${STATUS_TEXT[row.state]}`}
                          >
                            {row.status}
                          </Text>
                        ) : null}
                      </View>
                    );
                    return (
                      <View class="gap-1" testID={`onboarding-row-${row.id}`}>
                        {owns ? (
                          <Collapsible
                            open={guideOpen()}
                            reveal={!reduceMotion()}
                            class="gap-1.5"
                            content={guideBody(guide)}
                          >
                            {rowHeader}
                          </Collapsible>
                        ) : (
                          rowHeader
                        )}
                      </View>
                    );
                  })}
                </View>
              );
            })()}
            {current().guide !== null && guideAtRow(current()) === null ? guideBody(current().guide!) : null}
          </View>
        </View>
      </Scroll>
      {current().primaryAction || current().secondaryAction ? (
        <View
          testID="onboarding-actions"
          class="shrink-0 flex-row items-center gap-3 px-[30px] pt-1 pb-2"
          onLayout={(event) => actionsHeight.set(event.bounds.size.height)}
        >
          {(() => {
            const action = current().primaryAction;
            return action ? (
              <Button
                testID="onboarding-primary"
                accessibilityLabel={action.label}
                onPress={action.run}
                class={`min-h-[50px] flex-1 items-center justify-center rounded-[12px] bg-[#a9d5ff] px-4 py-2 ${ONBOARDING_FOCUS}`}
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
                class={`min-h-[44px] flex-1 items-center justify-center rounded-[12px] px-4 py-2 ${ONBOARDING_FOCUS}`}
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
