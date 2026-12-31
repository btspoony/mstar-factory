import {
  Clipboard,
  Scroll,
  Text,
  View,
  announce,
  effect,
  signal,
  untracked,
} from "nsh";
import { Button } from "nsh/base";
import { BrandMark } from "./BrandMark";
import { FactoryScene } from "./FactoryScene";
import type {
  EngineChoiceState,
  EngineFlow,
  EngineViewModel,
  FactoryCatalogItem,
  FactoryEngineChoice,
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

/** Onboarding surface classes built from the shared Obsidian Carbon tokens. */
const ONBOARDING_PANEL = "bg-chrome-bg";
const ONBOARDING_LIST = "bg-surface";
const ONBOARDING_CARD = "rounded-(--radius-sm) border border-edge-strong bg-surface-raised";
const ONBOARDING_FOCUS = "focus-visible:ring-2 focus-visible:ring-focus";

const STAGES: readonly { readonly index: 0 | 1; readonly label: string }[] = [
  { index: 0, label: "选择驱动引擎" },
  { index: 1, label: "就绪" },
];

const ENGINE_PILL: Readonly<
  Record<EngineChoiceState, { readonly glyph: string; readonly tone: string }>
> = {
  ready: { glyph: "✓", tone: "text-positive" },
  pending: { glyph: "○", tone: "text-ink-dim" },
  checking: { glyph: "⋯", tone: "text-accent" },
  auth_unavailable: { glyph: "!", tone: "text-warn" },
  untrusted: { glyph: "■", tone: "text-danger" },
  probe_failed: { glyph: "×", tone: "text-danger" },
};

const STATE_HINT: Readonly<Record<EngineChoiceState, string>> = {
  ready: "保存成功后，下次启动将直接进入工作台。",
  pending: "已排队，将在当前检查完成后开始。",
  checking: "正在检查本机连接和授权状态……",
  auth_unavailable: "在终端完成登录后重新检查。",
  untrusted: "在终端核对入口来源和文件权限后重新检查。",
  probe_failed: "暂时无法确认运行状态，请检查后可重新检查。",
};

const COPY_ALERT: Readonly<Partial<Record<GuideCopyResult, string>>> = {
  unconfirmed: COPY_UNCONFIRMED_LABEL,
  failed: COPY_FAILED_LABEL,
};

function stepOf(stage: OnboardingStage): 0 | 1 {
  return stage === 0 ? 0 : 1;
}

/** Splits a list into rows of two so cards share an even two-column grid. */
function pairRows<T>(items: readonly T[]): T[][] {
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += 2) rows.push(items.slice(i, i + 2));
  return rows;
}

interface OnboardingViewProps {
  readonly flow: EngineFlow;
}

/** The guided first-run surface: an asymmetric split grid with brand, steps,
 * detail and fixed action on the left, and grouped two-column engine cards with
 * a collapsed 26-entry catalog on the right. */
export function OnboardingView(props: OnboardingViewProps) {
  const vm = signal<EngineViewModel>(props.flow.state());
  const catalogOpen = signal(false);
  const copyFeedback = signal<{ attempt: number; key: string; result: GuideCopyResult } | null>(null);

  // The current check attempt: a new bounded check starts one, and a copy reply that
  // belongs to an older attempt is dropped instead of shown.
  let attempt = 0;
  let busy = false;
  let lastStage: OnboardingStage | null = null;
  let guideTitle: string | null = null;
  const choiceStates = new Map<string, EngineChoiceState>();

  const apply = (next: EngineViewModel) => {
    untracked(() => {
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
      vm.set(next);
    });
  };

  effect(() => {
    const flow = props.flow;
    apply(flow.state());
    return flow.subscribe(() => apply(flow.state()));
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
        untracked(() => copyFeedback.set({ attempt: at, key, result }));
        if (result === "copied") announce(COPIED_LABEL);
      }
    });
  };

  const guideBody = (guide: FactoryGuide) => (
    <View
      testID="onboarding-guide"
      class={`gap-1.5 ${ONBOARDING_CARD} px-3 py-2.5`}
    >
      <Text class="text-(length:--text-copy) font-semibold text-ink">{guide.title}</Text>
      {guide.steps.map((step, index) => {
        const feedback = step.command === undefined ? null : feedbackOf(index, step.command);
        const alert = feedback === null ? undefined : COPY_ALERT[feedback];
        return (
          <View class="gap-1" testID={`guide-step-${index}`}>
            <Text class="text-(length:--text-label) leading-[1.6] text-ink-dim">
              {`${index + 1}. ${step.detail}`}
            </Text>
            {step.command === undefined ? null : (
              <View class="gap-1">
                <View class="flex-row items-center gap-2 rounded-(--radius-sm) border border-edge bg-code-bg px-3 py-1.5">
                  <View selectable class="flex-1">
                    <Text testID={`guide-command-${index}`} class="font-mono text-(length:--text-label) text-ink">
                      {step.command}
                    </Text>
                  </View>
                  <Button
                    testID={`guide-copy-${index}`}
                    hitSlop={5}
                    accessibilityLabel={COPY_COMMAND_ACCESSIBLE_LABEL}
                    onPress={() => copy(step, index)}
                    class={`min-h-8 items-center justify-center rounded-(--radius-sm) px-2.5 py-1 ${ONBOARDING_FOCUS}`}
                  >
                    <Text
                      class={`text-(length:--text-label) ${feedback === "copied" ? "text-positive" : "text-ink"}`}
                    >
                      {feedback === "copied" ? COPIED_LABEL : COPY_COMMAND_LABEL}
                    </Text>
                  </Button>
                </View>
                {alert === undefined ? null : (
                  <Text
                    testID={`guide-copy-feedback-${index}`}
                    accessibilityLiveRegion="polite"
                    class={`text-(length:--text-label) ${feedback === "failed" ? "text-danger" : "text-warn"}`}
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
            class={`min-h-10 self-start items-center justify-center rounded-(--radius-sm) bg-accent px-3 py-1.5 disabled:opacity-40 ${ONBOARDING_FOCUS}`}
          >
            <Text class="text-(length:--text-label) font-semibold text-primary-ink">
              {guide.action.busy ? "正在处理……" : guide.action.label}
            </Text>
          </Button>
          {guide.action.failure === null ? null : (
            <Text
              testID="guide-action-failure"
              accessibilityLiveRegion="polite"
              class="text-(length:--text-label) leading-[1.5] text-danger"
            >
              {guide.action.failure}
            </Text>
          )}
        </View>
      )}
    </View>
  );

  const engineCard = (choice: FactoryEngineChoice) => {
    const pill = ENGINE_PILL[choice.state];
    return (
      <Button
        testID={`engine-row-${choice.id}`}
        role="option"
        selected={choice.selected}
        accessibilityLabel={`${choice.label}：${choice.status}`}
        accessibilityState={{ selected: choice.selected }}
        onPress={choice.select}
        class={`min-h-[72px] min-w-0 flex-1 flex-row items-center gap-2.5 border px-3 py-2 rounded-(--radius-sm) ${ONBOARDING_FOCUS} ${
          choice.selected ? "border-accent bg-bubble" : "border-edge-strong bg-surface-raised"
        }`}
      >
        <View
          class={`h-[14px] w-[14px] shrink-0 items-center justify-center rounded-(--radius-full) border ${
            choice.selected ? "border-accent bg-accent" : "border-ink-faint"
          }`}
        >
          {choice.selected ? <View class="h-[6px] w-[6px] rounded-(--radius-full) bg-primary-ink" /> : null}
        </View>
        <View class="min-w-0 flex-1 items-start gap-1">
          <Text
            class={`text-(length:--text-heading) font-semibold ${choice.selected ? "text-accent" : "text-ink"}`}
          >
            {choice.label}
          </Text>
          <View
            testID={`engine-status-${choice.id}`}
            class="flex-row items-center gap-1"
          >
            <Text class={`text-(length:--text-label) font-semibold ${pill.tone}`}>{pill.glyph}</Text>
            <Text class={`text-(length:--text-label) font-semibold ${pill.tone}`}>{choice.status}</Text>
          </View>
        </View>
      </Button>
    );
  };

  const curatedCard = (item: FactoryCatalogItem) => (
    <View
      testID={`curated-${item.id}`}
      class="min-w-0 flex-1 gap-1 rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-3 py-2"
    >
      <Text class="text-(length:--text-copy) font-semibold text-ink">{item.label}</Text>
      <Text class="text-(length:--text-label) leading-[1.45] text-ink-dim">{item.guidance}</Text>
    </View>
  );

  const choiceGroup = (
    title: string,
    testID: string,
    items: readonly FactoryEngineChoice[],
  ) => (
    <View testID={testID} class="gap-2">
      <View class="flex-row items-center gap-1.5">
        <Text class="text-(length:--text-heading) font-semibold text-ink">{title}</Text>
        <Text class="text-(length:--text-label) text-ink-dim">{String(items.length)}</Text>
      </View>
      <View role="listbox" accessibilityLabel={`${title}的驱动引擎`} class="gap-2">
        {pairRows(items).map((row) => (
          <View class="flex-row gap-2">
            {row.map((choice) => engineCard(choice))}
          </View>
        ))}
      </View>
    </View>
  );

  const catalogToggle = () => (
    <Button
      testID="catalog-toggle"
      expanded={catalogOpen()}
      accessibilityLabel={`查看全部 26 个支持列表，${catalogOpen() ? "收起" : "展开"}`}
      onPress={() => catalogOpen.set(!catalogOpen())}
      class={`min-h-10 w-full flex-row items-center justify-center gap-2 rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-3 py-2 ${ONBOARDING_FOCUS}`}
    >
      <Text class="text-(length:--text-label) font-semibold text-ink-dim">查看全部 26 个支持列表</Text>
      <Text class="text-(length:--text-label) text-ink-dim">{catalogOpen() ? "▴" : "▾"}</Text>
    </Button>
  );

  const selectedChoice = () => current().choices.find((choice) => choice.selected) ?? null;

  const usableChoices = () =>
    current().choices.filter(
      (choice) => choice.state === "ready" || choice.state === "pending" || choice.state === "checking",
    );
  const blockedChoices = () =>
    current().choices.filter(
      (choice) =>
        choice.state === "auth_unavailable" || choice.state === "untrusted" || choice.state === "probe_failed",
    );

  return (
    <View testID="onboarding" class={`h-full w-full flex-row font-sans ${ONBOARDING_PANEL}`}>
      <View
        testID="onboarding-left"
        class="w-[400px] shrink-0 flex-col border-r border-edge bg-chrome-bg"
      >
        <View class="shrink-0 items-start px-5 pt-4">
          <BrandMark size={36} testID="onboarding-brand-mark" />
        </View>
        <View class="shrink-0 items-center px-5 pt-4 pb-1">
          <FactoryScene stage={current().stage} lit={current().litFactory} />
        </View>
        <View
          testID="onboarding-stages"
          accessibilityLabel="设置步骤"
          class="shrink-0 flex-row items-center justify-center gap-2 px-5 pb-2"
        >
          {STAGES.map((item, position) => {
            const active = stepOf(current().stage) === item.index;
            const done = stepOf(current().stage) > item.index;
            return (
              <View class="flex-row items-center gap-2">
                {position > 0 ? <View class="h-px w-[24px] bg-edge-strong" /> : null}
                <View
                  testID={`onboarding-step-${item.index}`}
                  accessibilityLabel={`第 ${item.index + 1} 步 ${item.label}`}
                  accessibilityState={{ selected: active, current: active ? "step" : false }}
                  class={`h-[20px] w-[20px] items-center justify-center rounded-(--radius-full) ${
                    active || done ? "bg-accent" : "border border-edge-strong"
                  }`}
                >
                  <Text
                    class={`text-(length:--text-label) font-semibold ${
                      active || done ? "text-primary-ink" : "text-ink-dim"
                    }`}
                  >
                    {done ? "✓" : String(item.index + 1)}
                  </Text>
                </View>
                <Text
                  class={`text-(length:--text-label) ${
                    active ? "font-semibold text-ink" : done ? "text-ink-dim" : "text-ink-faint"
                  }`}
                >
                  {item.label}
                </Text>
              </View>
            );
          })}
        </View>
        <Scroll testID="onboarding-scroll" class="flex-1" contentClass="gap-2 px-5 pb-2">
          <Text testID="onboarding-title" class="text-(length:--text-heading) font-semibold text-ink">
            {current().title}
          </Text>
          {current().busy ? (
            <View
              testID="scanning-row"
              class="min-h-10 flex-row items-center gap-2 rounded-(--radius-sm) border border-edge bg-code-bg px-3 py-2"
            >
              <Text class="text-(length:--text-label) text-ink-dim">正在读取本机已安装的驱动引擎……</Text>
            </View>
          ) : null}
          {selectedChoice() !== null ? (
            <View testID="onboarding-detail" class="gap-1.5">
              <Text
                testID="onboarding-selected"
                class="text-(length:--text-heading) font-semibold text-ink"
              >
                {selectedChoice()!.label}
              </Text>
              <Text class="text-(length:--text-label) leading-[1.6] text-ink-dim">
                {STATE_HINT[selectedChoice()!.state]}
              </Text>
            </View>
          ) : null}
          {current().guide !== null ? guideBody(current().guide!) : null}
        </Scroll>
        {current().primaryAction || current().secondaryAction ? (
          <View
            testID="onboarding-actions"
            class="shrink-0 flex-row items-center justify-between gap-2 px-5 pt-2 pb-4"
          >
            {(() => {
              const action = current().secondaryAction;
              return action ? (
                <Button
                  testID={action.label === "停止检查" ? "onboarding-stop" : "onboarding-rescan"}
                  accessibilityLabel={action.label}
                  onPress={action.run}
                  class={`min-h-10 items-center justify-center rounded-(--radius-sm) border border-edge-strong px-3 py-1.5 ${ONBOARDING_FOCUS}`}
                >
                  <Text class="text-(length:--text-label) text-ink-dim">{action.label}</Text>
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
                  class={`min-h-10 min-w-[120px] items-center justify-center rounded-(--radius-sm) bg-accent px-4 py-1.5 disabled:opacity-40 ${ONBOARDING_FOCUS}`}
                >
                  <Text class="text-(length:--text-label) font-semibold text-primary-ink">{action.label}</Text>
                </Button>
              ) : null;
            })()}
          </View>
        ) : null}
      </View>
      <View testID="onboarding-list" class={`min-w-0 flex-1 flex-col ${ONBOARDING_LIST}`}>
        {current().busy ? (
          <View class="flex-1 items-center justify-center gap-2 px-4">
            <Text class="text-(length:--text-heading) font-semibold text-accent">⋯</Text>
            <Text class="text-(length:--text-copy) text-ink-dim">正在扫描本机驱动引擎……</Text>
          </View>
        ) : (
          <>
            <Scroll testID="onboarding-list-scroll" class="flex-1" contentClass="gap-3 px-4 pt-4 pb-2">
              {catalogOpen() ? (
                <View class="gap-2">
                  <Text class="text-(length:--text-heading) font-semibold text-ink">全部 26 个驱动引擎</Text>
                  <View
                    testID="catalog-list"
                    role="list"
                    accessibilityLabel="全部 26 个支持的驱动引擎"
                    class="gap-2"
                  >
                    {current().catalog.map((item) => (
                      <View
                        testID={`catalog-item-${item.id}`}
                        accessibilityLabel={`${item.label}，${item.transportLabel}`}
                        class="flex-row items-start gap-2 rounded-(--radius-sm) border border-edge bg-surface-raised px-3 py-2"
                      >
                        <View class="min-w-0 flex-1 gap-0.5">
                          <Text class="text-(length:--text-copy) font-semibold text-ink">{item.label}</Text>
                          <Text class="text-(length:--text-label) leading-[1.4] text-ink-dim">
                            {item.guidance}
                          </Text>
                        </View>
                        <View class="shrink-0 rounded-(--radius-full) border border-edge-strong bg-bubble px-2 py-0.5">
                          <Text class="text-(length:--text-label) font-semibold text-ink-dim">
                            {item.transportLabel}
                          </Text>
                        </View>
                      </View>
                    ))}
                  </View>
                </View>
              ) : current().choices.length > 0 ? (
                <View role="listbox" accessibilityLabel="本机已发现的驱动引擎" class="gap-3">
                  {usableChoices().length > 0
                    ? choiceGroup("已安装可用", "group-usable", usableChoices())
                    : null}
                  {blockedChoices().length > 0
                    ? choiceGroup("需要处理", "group-attention", blockedChoices())
                    : null}
                </View>
              ) : current().empty ? (
                <View class="gap-2">
                  <View class="flex-row items-center gap-1.5">
                    <Text class="text-(length:--text-heading) font-semibold text-ink">精选驱动引擎</Text>
                    <Text class="text-(length:--text-label) text-ink-dim">
                      {String(current().curated.length)}
                    </Text>
                  </View>
                  <View
                    testID="curated-list"
                    role="list"
                    accessibilityLabel="精选驱动引擎"
                    class="gap-2"
                  >
                    {pairRows(current().curated).map((row) => (
                      <View class="flex-row gap-2">
                        {row.map((item) => curatedCard(item))}
                      </View>
                    ))}
                  </View>
                </View>
              ) : null}
            </Scroll>
            {current().catalog.length > 0 ? (
              <View class="shrink-0 px-4 pt-1 pb-4">{catalogToggle()}</View>
            ) : null}
          </>
        )}
      </View>
    </View>
  );
}
