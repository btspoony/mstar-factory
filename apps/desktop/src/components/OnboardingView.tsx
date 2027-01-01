import {
  Canvas,
  Clipboard,
  Path2D,
  Scroll,
  Text,
  View,
  announce,
  effect,
  signal,
  token,
  untracked,
} from "nsh";
import { Button } from "nsh/base";
import { AgentsHub } from "agents-hub";
import type { HarnessIconView } from "agents-hub";
import { BrandMark } from "./BrandMark";
import { FactoryScene } from "./FactoryScene";
import { agentByEntry, agentName } from "../agents-hub-catalog";
import { PERSISTENCE_ERROR, PERSISTENCE_GUIDE_TITLE } from "../agents-hub-engine";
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
const ONBOARDING_FOCUS = "focus-visible:ring-2 focus-visible:ring-focus";
// Explicit basis-0 keeps both cells of a two-column row strictly equal regardless of content.
const GRID_CELL = { flexGrow: 1, flexShrink: 1, flexBasis: 0 } as const;
// Matches the card box so the odd trailing cell shares the two-column width exactly.
const ONBOARDING_GRID_PLACEHOLDER = "min-h-[64px] min-w-0 rounded-(--radius-sm) border border-edge-strong px-2 py-2";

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
  ready: "保存成功后，下次启动将直接进入工厂。",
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

/** p1 lights the scene at stage 2 once a ready engine is selected; flow fields stand otherwise. */
export function onboardingSceneState(
  stage: OnboardingStage,
  litFactory: boolean,
  selectedState: EngineChoiceState | null,
): { readonly stage: OnboardingStage; readonly lit: boolean } {
  const ready = selectedState === "ready";
  return { stage: ready ? 2 : stage, lit: ready || litFactory };
}

function transportLabelOf(entry: string): string {
  return agentByEntry(entry)?.transportLabel ?? "";
}

const PATH_CACHE = new Map<string, Path2D>();

function cachedPath(d: string): Path2D {
  let path = PATH_CACHE.get(d);
  if (path === undefined) {
    path = new Path2D(d);
    PATH_CACHE.set(d, path);
  }
  return path;
}

function monogram(name: string): string {
  const words = name.match(/[A-Za-z0-9]+/g) ?? [];
  const first = words[0] ?? "?";
  return (words.length >= 2 ? first[0] + words[1][0] : first.slice(0, 2)).toUpperCase();
}

/** Official agents-hub icon, or a deterministic monogram when the harness ships none. */
export function engineIcon(entry: string): HarnessIconView {
  const name = agentName(entry);
  const icon = AgentsHub.harnessIconOrFallback(entry, name);
  if (icon.kind === "official" && icon.paths.length > 0) return icon;
  return { ...icon, initials: icon.initials?.trim() || monogram(name) };
}

interface IconViewBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

function parseIconViewBox(viewBox: string): IconViewBox {
  const parts = viewBox.trim().split(/[\s,]+/).map(Number);
  if (parts.length === 4 && parts.every(Number.isFinite) && parts[2] > 0 && parts[3] > 0) {
    return { x: parts[0], y: parts[1], width: parts[2], height: parts[3] };
  }
  return { x: 0, y: 0, width: 24, height: 24 };
}

/** Monochrome token-only engine icon from official agents-hub 0.7.0 assets. */
export function EngineBadgeMark(props: {
  readonly entry: string;
  readonly size?: number;
  readonly tone?: "accent" | "ink-dim";
}) {
  const size = props.size ?? 20;
  const icon = engineIcon(props.entry);
  const viewBox = parseIconViewBox(icon.viewBox);
  return (
    <Canvas
      testID={`engine-mark-${props.entry}`}
      accessibilityElementsHidden
      style={{ width: size, height: size, pointerEvents: "none" }}
      draw={(cx, box) => {
        const color = token(props.tone ?? "ink-dim");
        cx.save();
        cx.fillStyle = color;
        cx.strokeStyle = color;
        cx.lineCap = "round";
        cx.lineJoin = "round";
        if (icon.paths.length === 0) {
          cx.font = `600 ${Math.round(size * 0.42)}px sans-serif`;
          cx.textAlign = "center";
          cx.textBaseline = "middle";
          cx.fillText(icon.initials ?? "?", box.width / 2, box.height / 2);
        } else {
          cx.scale(box.width / viewBox.width, box.height / viewBox.height);
          cx.translate(-viewBox.x, -viewBox.y);
          for (const glyph of icon.paths) {
            const p = cachedPath(glyph.d);
            if (glyph.stroke) {
              cx.lineWidth = glyph.strokeWidth ?? 1.5;
              cx.stroke(p);
            } else {
              cx.fill(p, glyph.fillRule);
            }
          }
        }
        cx.restore();
      }}
    />
  );
}

const MINI_ICON_SIDE = 12;

const MINI_ICON_PATHS = {
  scan: "M20 10a8.2 8.2 0 0 0-14-4L3 9m0-5v5h5m-4 5a8.2 8.2 0 0 0 14 4l3-3m0 5v-5h-5",
  catalog: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  next: "m9 6 6 6-6 6",
  copy: "M8 8h12v13H8zM15 5V3H3v12h2",
  laptop: "M4 16V5h16v11M2 18h20l-1 2H3z",
  desk: "M4 5h16v12H4ZM2 20h20m-12 0h4",
  info: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 11v6m0-10v.4",
} as const;

export type MiniIconName = keyof typeof MINI_ICON_PATHS;

/** 12x12 token-only line icon ported from onboarding-p1.html `paths`. */
export function MiniIcon(props: {
  readonly name: MiniIconName;
  readonly tone?: "ink" | "ink-dim";
  readonly rotate?: number;
  readonly testID?: string;
}) {
  const path = cachedPath(MINI_ICON_PATHS[props.name]);
  return (
    <Canvas
      testID={props.testID}
      accessibilityElementsHidden
      style={{ width: MINI_ICON_SIDE, height: MINI_ICON_SIDE, pointerEvents: "none" }}
      draw={(cx, box) => {
        cx.save();
        cx.scale(box.width / 24, box.height / 24);
        if (props.rotate !== undefined) {
          cx.translate(12, 12);
          cx.rotate((props.rotate * Math.PI) / 180);
          cx.translate(-12, -12);
        }
        cx.strokeStyle = token(props.tone ?? "ink-dim");
        cx.lineWidth = 1.8;
        cx.lineCap = "round";
        cx.lineJoin = "round";
        cx.stroke(path);
        cx.restore();
      }}
    />
  );
}

/** Decorative glyph kept out of the accessibility tree; pair it with readable state text. */
export function DecorativeGlyph(props: {
  readonly glyph: string;
  readonly testID?: string;
  readonly class?: string;
}) {
  return (
    <Text testID={props.testID} accessibilityElementsHidden class={props.class}>
      {props.glyph}
    </Text>
  );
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
    // Flow notifications can arrive outside effect tracking; writes here must stay untracked.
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

  const rescanButton = () => {
    const action = current().secondaryAction;
    if (action === null || action.label !== "重新扫描") return null;
    return (
      <Button
        testID="onboarding-rescan"
        accessibilityLabel={action.label}
        onPress={action.run}
        class={`min-h-9 shrink-0 flex-row items-center justify-center gap-1.5 rounded-(--radius-xs) px-2 py-1 hover:bg-surface-hover ${ONBOARDING_FOCUS}`}
      >
        <MiniIcon name="scan" />
        <Text class="text-(length:--text-label) text-ink-dim">{action.label}</Text>
      </Button>
    );
  };

  const guideBody = (guide: FactoryGuide) => (
    <View testID="onboarding-guide" class="gap-1">
      {guide.title === current().title && !current().empty ? null : (
        <View class="flex-row items-center gap-1.5">
          {current().empty ? <MiniIcon name="laptop" /> : null}
          <Text
            style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
            class="min-w-0 flex-1 text-(length:--text-copy) font-semibold text-ink"
          >
            {guide.title}
          </Text>
        </View>
      )}
      {guide.steps.map((step, index) => {
        const feedback = step.command === undefined ? null : feedbackOf(index, step.command);
        const alert = feedback === null ? undefined : COPY_ALERT[feedback];
        return (
          <View class="gap-1" testID={`guide-step-${index}`}>
            <Text class="text-(length:--text-label) leading-[1.5] text-ink-dim">
              {`${index + 1}. ${step.detail}`}
            </Text>
            {step.command === undefined ? null : (
              <View class="gap-1">
                <View class="flex-row items-center gap-2 rounded-(--radius-sm) border border-edge bg-code-bg pl-2.5 pr-1 py-1">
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
                    class={`min-h-8 flex-row items-center justify-center gap-1 rounded-(--radius-sm) px-2.5 py-1 hover:bg-surface-hover ${ONBOARDING_FOCUS}`}
                  >
                    <MiniIcon name="copy" tone={feedback === "copied" ? "ink" : "ink-dim"} />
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
            class={`min-h-9 self-start flex-row items-center justify-center gap-1.5 rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-3 py-1 disabled:opacity-40 ${ONBOARDING_FOCUS}`}
          >
            <MiniIcon name="scan" tone="ink" />
            <Text class="text-(length:--text-label) font-semibold text-ink">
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

  const recoveryCard = (guide: FactoryGuide) => (
    <View
      testID="onboarding-recovery-card"
      class="gap-1 rounded-(--radius-sm) border border-warn bg-surface-raised px-3 py-2"
    >
      {guideBody(guide)}
    </View>
  );

  const engineCard = (choice: FactoryEngineChoice) => {
    const pill = ENGINE_PILL[choice.state];
    const protocol = transportLabelOf(choice.id);
    return (
      <Button
        testID={`engine-row-${choice.id}`}
        role="option"
        selected={choice.selected}
        accessibilityLabel={`${choice.label}：${choice.status}`}
        accessibilityState={{ selected: choice.selected }}
        onPress={choice.select}
        style={GRID_CELL}
        class={`min-h-[64px] min-w-0 flex-col justify-center gap-1 rounded-(--radius-sm) border px-2 py-2 ${ONBOARDING_FOCUS} ${
          choice.selected ? "border-accent bg-bubble" : "border-edge-strong bg-surface-raised"
        }`}
      >
        <View class="min-w-0 flex-row items-center gap-1.5">
          <EngineBadgeMark entry={choice.id} size={20} tone={choice.selected ? "accent" : "ink-dim"} />
          <Text
            style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
            class={`min-w-0 flex-1 text-(length:--text-ui) font-semibold ${choice.selected ? "text-accent" : "text-ink"}`}
          >
            {choice.label}
          </Text>
        </View>
        <View class="min-w-0 flex-row items-center gap-1">
          {protocol.length > 0 ? (
            <Text
              testID={`engine-protocol-${choice.id}`}
              style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
              class="min-w-0 flex-1 text-(length:--text-label) text-ink-dim"
            >
              {protocol}
            </Text>
          ) : null}
          {protocol.length > 0 ? (
            <View testID={`engine-divider-${choice.id}`} class="self-stretch w-px shrink-0 bg-edge-strong" />
          ) : null}
          <View
            testID={`engine-status-${choice.id}`}
            accessibilityLabel={choice.status}
            class="shrink-0 flex-row items-center gap-1"
          >
            {choice.state === "ready" ? (
              <View
                testID={`engine-ready-dot-${choice.id}`}
                accessibilityElementsHidden
                class="min-h-2 min-w-2 shrink-0 rounded-(--radius-full) bg-positive"
              />
            ) : (
              <>
                <DecorativeGlyph glyph={pill.glyph} class={`text-(length:--text-label) font-semibold ${pill.tone}`} />
                <Text class={`text-(length:--text-label) font-semibold ${pill.tone}`}>{choice.status}</Text>
              </>
            )}
          </View>
        </View>
      </Button>
    );
  };

  const curatedCard = (item: FactoryCatalogItem) => (
    <View
      testID={`curated-${item.id}`}
      style={GRID_CELL}
      class="min-h-[64px] min-w-0 flex-col justify-center gap-1 rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-2 py-2"
    >
      <View class="min-w-0 flex-row items-center gap-1.5">
        <EngineBadgeMark entry={item.id} size={20} />
        <Text
          class="min-w-0 flex-1 text-(length:--text-ui) font-semibold text-ink"
        >
          {item.label}
        </Text>
      </View>
      <View class="min-w-0 flex-row items-center gap-1">
        <Text
          style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
          class="min-w-0 flex-1 text-(length:--text-label) text-ink-dim"
        >
          {item.transportLabel}
        </Text>
        <View class="self-stretch w-px shrink-0 bg-edge-strong" />
        <Text
          testID={`curated-state-${item.id}`}
          accessibilityLabel="未安装"
          class="shrink-0 text-(length:--text-label) text-ink-dim"
        >
          <DecorativeGlyph glyph="○ " />未安装
        </Text>
      </View>
    </View>
  );

  const choiceGroup = (
    title: string,
    testID: string,
    items: readonly FactoryEngineChoice[],
    withRescan: boolean,
    withCatalogToggle: boolean,
  ) => {
    const rows = pairRows(items);
    return (
      <View testID={testID} class="gap-2">
        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-1.5">
            <Text class="text-(length:--text-heading) font-semibold text-ink">{title}</Text>
            <Text class="text-(length:--text-label) text-ink-dim">{String(items.length)}</Text>
          </View>
          {withRescan ? rescanButton() : null}
        </View>
        <View role="listbox" accessibilityLabel={`${title}的驱动引擎`} class="gap-2">
          {rows.map((row, index) => (
            <View class="flex-row gap-2">
              {row.map((choice) => engineCard(choice))}
              {row.length === 1 ? (
                index === rows.length - 1 && withCatalogToggle
                  ? catalogToggle("cell")
                  : <View class={ONBOARDING_GRID_PLACEHOLDER} style={{ ...GRID_CELL, opacity: 0 }} />
              ) : null}
            </View>
          ))}
        </View>
      </View>
    );
  };

  const catalogToggle = (mode: "full" | "cell" | "compact" = "full") => {
    const open = catalogOpen();
    const box =
      mode === "cell"
        ? "min-h-[64px] min-w-0 gap-1 rounded-(--radius-sm) border border-dashed border-edge-strong bg-surface-raised px-2 py-2 hover:bg-surface-hover"
        : mode === "compact"
          ? "min-h-8 shrink-0 gap-1.5 rounded-(--radius-xs) bg-surface-hover px-2.5 py-1"
          : "min-h-10 w-full gap-2 rounded-(--radius-sm) border border-dashed border-edge-strong bg-surface-raised px-3 py-2 hover:bg-surface-hover";
    return (
      <Button
        testID="catalog-toggle"
        expanded={open}
        accessibilityLabel={`查看全部 26 个支持列表，${open ? "收起" : "展开"}`}
        onPress={() => catalogOpen.set(!open)}
        style={mode === "cell" ? GRID_CELL : undefined}
        class={`${box} flex-row items-center justify-center ${ONBOARDING_FOCUS}`}
      >
        {mode === "full" ? <MiniIcon name="catalog" /> : null}
        <Text
          style={mode === "cell" ? { numberOfLines: 2, textAlign: "center" } : undefined}
          class={`${mode === "cell" ? "min-w-0 " : ""}text-(length:--text-label) ${mode === "compact" ? "text-ink-dim" : "font-semibold text-ink-dim"}`}
        >
          {open ? "收起列表" : "查看全部 26 个支持列表"}
        </Text>
        <MiniIcon name="next" rotate={open ? 90 : 0} />
      </Button>
    );
  };

  const selectedChoice = () => current().choices.find((choice) => choice.selected) ?? null;
  const persistenceFailure = () => current().guide?.title === PERSISTENCE_GUIDE_TITLE;
  /** Per-engine recovery guidance renders in the right column; other guides stay in the left. */
  const recoveryGuide = (): FactoryGuide | null => {
    const guide = current().guide;
    return guide !== null && selectedChoice() !== null && !persistenceFailure() ? guide : null;
  };

  const selectedSummary = (hint: string) => {
    const choice = selectedChoice();
    if (choice === null) return null;
    const protocol = transportLabelOf(choice.id);
    return (
      <View testID="onboarding-detail" class="gap-1">
        <View class="min-w-0 flex-row items-center gap-2">
          <EngineBadgeMark entry={choice.id} size={20} tone="accent" />
          <Text
            testID="onboarding-selected"
            class="min-w-0 flex-1 text-(length:--text-heading) font-semibold text-ink"
          >
            {choice.label}
          </Text>
          {protocol.length > 0 ? (
            <Text
              testID="onboarding-selected-protocol"
              style={{ numberOfLines: 1 }}
              class="shrink-0 text-(length:--text-label) text-ink-dim"
            >
              {protocol}
            </Text>
          ) : null}
        </View>
        <Text testID="onboarding-detail-hint" class="text-(length:--text-label) leading-[1.5] text-ink-dim">
          {hint}
        </Text>
      </View>
    );
  };

  const idleGuidance = () => {
    const found = current().choices.length;
    return (
      <View testID="onboarding-idle" class="gap-2">
        <View class="flex-row items-center gap-1.5">
          <MiniIcon name="laptop" />
          <Text
            testID="onboarding-idle-title"
            style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
            class="min-w-0 flex-1 text-(length:--text-copy) font-semibold text-ink"
          >
            {`本机已发现 ${found} 个驱动引擎`}
          </Text>
        </View>
        <Text testID="onboarding-idle-hint" class="text-(length:--text-label) leading-[1.5] text-ink-dim">
          选择一项查看检查结果，就绪后即可进入工厂。
        </Text>
      </View>
    );
  };

  /** p1 Tab 5 Option A: a flat top-line environment summary pinned above the settings hint. */
  const environmentSummary = () => {
    const ready = current().choices.filter((choice) => choice.state === "ready").length;
    const attention = blockedChoices().length;
    return (
      <View class="shrink-0 px-4">
        <View testID="onboarding-idle-summary" class="gap-1.5 border-t border-edge pt-3 pb-2">
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-1.5">
              <MiniIcon name="desk" />
              <Text class="text-(length:--text-label) font-semibold text-ink">本机环境</Text>
            </View>
            <Text testID="onboarding-idle-counts" class="shrink-0 text-(length:--text-label) text-ink-dim">
              {`已就绪 ${ready} · 需处理 ${attention}`}
            </Text>
          </View>
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-(length:--text-label) text-ink-dim">下一步</Text>
            <Text class="text-(length:--text-label) text-ink">进入工厂，选择项目</Text>
          </View>
        </View>
      </View>
    );
  };

  const catalogStateOf = (entry: string): { readonly label: string; readonly tone: string } => {
    const choice = current().choices.find((item) => item.id === entry);
    if (choice === undefined) return { label: "未安装", tone: "text-ink-dim" };
    if (choice.state === "ready") return { label: "已就绪", tone: "text-positive" };
    if (choice.state === "auth_unavailable") return { label: "需登录", tone: "text-warn" };
    return { label: choice.status, tone: "text-ink-dim" };
  };

  const readyLegend = () => (
    <View
      testID="onboarding-ready-legend"
      class="shrink-0 flex-row items-center justify-between gap-2 px-3 pb-2 pt-1"
    >
      <View class="flex-row items-center gap-1.5">
        <View
          testID="onboarding-ready-legend-dot"
          accessibilityElementsHidden
          class="min-h-2 min-w-2 shrink-0 rounded-(--radius-full) bg-positive"
        />
        <Text class="text-(length:--text-label) text-ink-dim">已就绪</Text>
      </View>
      <Text class="text-(length:--text-label) text-ink-dim">仅列出本机已安装的驱动引擎</Text>
    </View>
  );

  const usableChoices = () =>
    current().choices.filter(
      (choice) => choice.state === "ready" || choice.state === "pending" || choice.state === "checking",
    );
  const blockedChoices = () =>
    current().choices.filter(
      (choice) =>
        choice.state === "auth_unavailable" || choice.state === "untrusted" || choice.state === "probe_failed",
    );
  const choicesView = () => {
    const usable = usableChoices();
    const blocked = blockedChoices();
    const toggleInUsable = blocked.length === 0 && usable.length % 2 === 1;
    const toggleInBlocked = blocked.length % 2 === 1;
    const toggleInline = current().choices.length > 0 && (toggleInUsable || toggleInBlocked);
    return (
      <View role="group" accessibilityLabel="本机已发现的驱动引擎" class="gap-3">
        {usable.length > 0
          ? choiceGroup("已安装可用", "group-usable", usable, true, toggleInUsable)
          : null}
        {blocked.length > 0
          ? choiceGroup("需要处理", "group-attention", blocked, usable.length === 0, toggleInBlocked)
          : null}
        {toggleInline || current().catalog.length === 0 ? null : catalogToggle("full")}
      </View>
    );
  };

  const scene = onboardingSceneState(
    current().stage,
    current().litFactory,
    selectedChoice()?.state ?? null,
  );

  return (
    <View testID="onboarding" class={`h-full w-full flex-row font-sans ${ONBOARDING_PANEL}`}>
      <View
        testID="onboarding-left"
        class="w-[392px] shrink-0 flex-col border-r border-edge bg-chrome-bg"
      >
        <View class="shrink-0 flex-row items-center gap-2.5 px-4 pt-3 pb-1">
          <BrandMark size={28} testID="onboarding-brand-mark" />
          <Text
            testID="onboarding-title"
            style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
            class="min-w-0 flex-1 text-(length:--text-title) font-semibold text-ink"
          >
            {current().title}
          </Text>
        </View>
        <View class="shrink-0 items-center px-4 pt-2 pb-1">
          <FactoryScene stage={scene.stage} lit={scene.lit} />
        </View>
        <View
          testID="onboarding-stages"
          accessibilityLabel="设置步骤"
          class="shrink-0 flex-row items-center justify-center gap-2 px-4 pb-2"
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
                  class={`min-h-[20px] min-w-[20px] items-center justify-center rounded-(--radius-full) ${
                    active || done ? "bg-accent" : "border border-edge-strong"
                  }`}
                >
                  {done ? (
                    <DecorativeGlyph
                      glyph="✓"
                      class={`text-(length:--text-label) font-semibold ${
                        active || done ? "text-primary-ink" : "text-ink-dim"
                      }`}
                    />
                  ) : (
                    <Text
                      class={`text-(length:--text-label) font-semibold ${
                        active || done ? "text-primary-ink" : "text-ink-dim"
                      }`}
                    >
                      {String(item.index + 1)}
                    </Text>
                  )}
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
        <Scroll testID="onboarding-scroll" class="min-h-0 flex-1" contentClass="gap-2 px-4 pt-1 pb-3">
          {persistenceFailure() ? (
            <View testID="onboarding-persistence-failure" class="gap-2">
              {selectedSummary("已保留本次选择。保存成功后才能进入工厂。")}
            </View>
          ) : recoveryGuide() !== null ? (
            selectedSummary(STATE_HINT[selectedChoice()!.state])
          ) : current().guide !== null ? (
            guideBody(current().guide!)
          ) : selectedChoice() !== null ? (
            selectedSummary(STATE_HINT[selectedChoice()!.state])
          ) : current().choices.length > 0 ? (
            idleGuidance()
          ) : null}
        </Scroll>
        {current().choices.length > 0 ? environmentSummary() : null}
        {current().primaryAction || current().secondaryAction ? (
          <View
            testID="onboarding-actions"
            class="shrink-0 flex-col gap-1.5 px-4 pt-2 pb-3"
          >
            {persistenceFailure() ? null : (
              <View class="min-w-0 flex-row items-center justify-between gap-2">
                <View class="min-w-0 flex-1 flex-row items-center justify-center gap-1.5">
                  <MiniIcon name="info" testID="onboarding-settings-icon-info" />
                  <Text
                    testID="onboarding-persistence-hint"
                    style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
                    class="min-w-0 text-(length:--text-label) text-ink-dim"
                  >
                    可随时在设置中更换
                  </Text>
                </View>
                {current().secondaryAction?.label === "停止检查" ? (
                  <Button
                    testID="onboarding-stop"
                    accessibilityLabel={current().secondaryAction!.label}
                    onPress={current().secondaryAction!.run}
                    class={`min-h-9 shrink-0 items-center justify-center rounded-(--radius-sm) border border-edge-strong px-2.5 py-1 ${ONBOARDING_FOCUS}`}
                  >
                    <Text class="text-(length:--text-label) text-ink-dim">{current().secondaryAction!.label}</Text>
                  </Button>
                ) : null}
              </View>
            )}
            {persistenceFailure() ? (
              <Text
                testID="onboarding-persistence-error"
                role="alert"
                accessibilityLabel={PERSISTENCE_ERROR}
                accessibilityLiveRegion="polite"
                class="text-(length:--text-label) leading-[1.5] text-danger"
              >
                <DecorativeGlyph glyph="× " />{PERSISTENCE_ERROR}
              </Text>
            ) : null}
            {current().primaryAction ? (
              <Button
                testID="onboarding-primary"
                accessibilityLabel={current().primaryAction!.label}
                disabled={current().primaryAction!.enabled === false}
                onPress={current().primaryAction!.run}
                class={`min-h-10 w-full items-center justify-center rounded-(--radius-sm) px-4 py-1.5 ${ONBOARDING_FOCUS} ${
                  current().primaryAction!.enabled === false
                    ? "border border-edge-strong bg-surface-hover"
                    : "bg-accent"
                }`}
              >
                <Text
                  class={`text-(length:--text-label) font-semibold ${
                    current().primaryAction!.enabled === false ? "text-ink-dim" : "text-primary-ink"
                  }`}
                >
                  {current().primaryAction!.label}
                </Text>
              </Button>
            ) : null}
          </View>
        ) : null}
      </View>
      <View testID="onboarding-list" class={`min-h-0 min-w-0 flex-1 flex-col ${ONBOARDING_LIST}`}>
        {current().busy ? (
          <View testID="onboarding-scanning" class="flex-1 items-center justify-center px-4">
            <DecorativeGlyph
              glyph="⋯"
              testID="onboarding-scanning-glyph"
              class="text-(length:--text-heading) font-semibold text-accent"
            />
          </View>
        ) : (
          <>
            <Scroll testID="onboarding-list-scroll" class="min-h-0 flex-1" contentClass="gap-3 px-3 pt-3 pb-2">
              {catalogOpen() ? (
                <View class="gap-2">
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-(length:--text-heading) font-semibold text-ink">全部 26 个驱动引擎</Text>
                    <View class="flex-row items-center gap-1">
                      {rescanButton()}
                      {catalogToggle("compact")}
                    </View>
                  </View>
                  <View
                    testID="catalog-list"
                    role="list"
                    accessibilityLabel="全部 26 个支持的驱动引擎"
                    class="gap-2"
                  >
                    {current().catalog.map((item) => {
                      const state = catalogStateOf(item.id);
                      return (
                        <View
                          testID={`catalog-item-${item.id}`}
                          accessibilityLabel={`${item.label}，${item.transportLabel}`}
                          class="flex-row items-start gap-2 rounded-(--radius-sm) border border-edge bg-surface-raised px-3 py-2"
                        >
                          <EngineBadgeMark entry={item.id} size={20} />
                          <View class="min-w-0 flex-1 gap-0.5">
                            <Text
                              style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
                              class="text-(length:--text-copy) font-semibold text-ink"
                            >
                              {item.label}
                            </Text>
                            <Text class="text-(length:--text-label) leading-[1.4] text-ink-dim">
                              {item.guidance}
                            </Text>
                          </View>
                          <View class="shrink-0 items-end gap-1">
                            <View class="rounded-(--radius-full) border border-edge-strong bg-bubble px-2 py-0.5">
                              <Text class="text-(length:--text-label) font-semibold text-ink-dim">
                                {item.transportLabel}
                              </Text>
                            </View>
                            <Text
                              testID={`catalog-state-${item.id}`}
                              class={`text-(length:--text-label) font-semibold ${state.tone}`}
                            >
                              {state.label}
                            </Text>
                          </View>
                        </View>
                      );
                    })}
                  </View>
                </View>
              ) : current().choices.length > 0 ? (
                <View class="gap-3">
                  {choicesView()}
                  {recoveryGuide() === null ? null : recoveryCard(recoveryGuide()!)}
                </View>
              ) : current().empty ? (
                <View class="gap-2">
                  <View class="flex-row items-center justify-between gap-2">
                    <View class="flex-row items-center gap-1.5">
                      <Text class="text-(length:--text-heading) font-semibold text-ink">精选驱动引擎</Text>
                      <Text class="text-(length:--text-label) text-ink-dim">
                        {String(current().curated.length)}
                      </Text>
                    </View>
                    {rescanButton()}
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
                        {row.length === 1 ? <View class={ONBOARDING_GRID_PLACEHOLDER} style={{ ...GRID_CELL, opacity: 0 }} /> : null}
                      </View>
                    ))}
                  </View>
                  {current().catalog.length > 0 ? catalogToggle("full") : null}
                </View>
              ) : (
                <View class="gap-3">
                  <View testID="onboarding-list-idle" class="flex-row items-center justify-end">
                    {rescanButton()}
                  </View>
                  {current().catalog.length > 0 ? catalogToggle("full") : null}
                </View>
              )}
            </Scroll>
            {!catalogOpen() && current().choices.length > 0 && recoveryGuide() === null
              ? readyLegend()
              : null}
          </>
        )}
      </View>
    </View>
  );
}
