/**
 * Closed set of 12 Factory Soft Dark preset TSX components for OpenUI dynamic
 * canvas boards.
 *
 * Design invariants:
 * - Uses ONLY Factory Soft Dark semantic Tailwind tokens (zero raw hex/color literals).
 * - Static rendering compliant with `prefers-reduced-motion: reduce` (no animation loops).
 * - Zero preselection on `DecisionCard`; `ActionBar` re-validates every action at render time.
 * - All live runtime metrics hydrate directly from `LiveRefDataSource` at 0 LLM Token.
 */
import { Text, View, signal, type ViewProps } from "nsh";
import { Button } from "nsh/base";
import type { L2DecisionCardItem } from "../console-state-v3";
import {
  validateOpenUIAction,
  type RawOpenUIActionInput,
  type SafeOpenUIAction,
} from "./actions";
import {
  parseLiveRefQueryExpr,
  resolveLiveRef,
  type LiveRefDataSource,
  type LiveRefResult,
} from "./live-ref";

export type OpenUITone = "info" | "warn" | "danger" | "positive";
export type OpenUIChecklistStatus = "pass" | "warn" | "blocked" | "pending";
export type OpenUIActionTone = "primary" | "secondary" | "danger" | "ghost";

const FOCUS_RING = "focus-visible:ring-2 focus-visible:ring-focus";
const DEFAULT_ACTION_BAR_TONE = "border-edge-strong bg-surface-raised text-ink";

const TONE_WRAP_CLASS: Readonly<Record<OpenUITone, string>> = {
  info: "border-accent bg-bubble",
  warn: "border-warn bg-surface-raised",
  danger: "border-danger bg-surface-raised",
  positive: "border-positive bg-surface-raised",
};

const TONE_BORDER_CLASS: Readonly<Record<OpenUITone, string>> = {
  info: "border-accent",
  warn: "border-warn",
  danger: "border-danger",
  positive: "border-positive",
};

const TONE_TEXT_CLASS: Readonly<Record<OpenUITone, string>> = {
  info: "text-accent",
  warn: "text-warn",
  danger: "text-danger",
  positive: "text-positive",
};

const TONE_DOT_CLASS: Readonly<Record<OpenUITone, string>> = {
  info: "bg-accent",
  warn: "bg-warn",
  danger: "bg-danger",
  positive: "bg-positive",
};

const CHECKLIST_GLYPH: Readonly<Record<OpenUIChecklistStatus, string>> = {
  pass: "✓",
  warn: "▲",
  blocked: "■",
  pending: "○",
};

const CHECKLIST_TONE_TEXT: Readonly<Record<OpenUIChecklistStatus, string>> = {
  pass: "text-positive",
  warn: "text-warn",
  blocked: "text-danger",
  pending: "text-ink-faint",
};

const CHECKLIST_BORDER: Readonly<Record<OpenUIChecklistStatus, string>> = {
  pass: "border-positive",
  warn: "border-warn",
  blocked: "border-danger",
  pending: "border-edge",
};

const ACTION_BUTTON_WRAP: Readonly<Record<OpenUIActionTone, string>> = {
  primary: "border-accent bg-accent",
  secondary: "border-edge-strong bg-surface-raised",
  danger: "border-danger bg-surface",
  ghost: "border-edge bg-surface",
};

const ACTION_BUTTON_TEXT: Readonly<Record<OpenUIActionTone, string>> = {
  primary: "text-primary-ink",
  secondary: "text-ink",
  danger: "text-danger",
  ghost: "text-ink-dim",
};

function statusToTone(status: string): OpenUITone {
  if (status === "blocked") return "danger";
  if (status === "attention") return "warn";
  if (status === "done") return "positive";
  return "info";
}

function normalizeTone(raw: unknown): OpenUITone {
  if (raw === "warn" || raw === "danger" || raw === "positive" || raw === "info") {
    return raw;
  }
  return "info";
}

function normalizeChecklistStatus(raw: unknown): OpenUIChecklistStatus {
  if (raw === "pass" || raw === "warn" || raw === "blocked" || raw === "pending") {
    return raw;
  }
  return "pending";
}

function queryLiveRef(
  rawExpr: string | undefined,
  liveSource: LiveRefDataSource,
): LiveRefResult | null {
  if (typeof rawExpr !== "string" || rawExpr.trim().length === 0) return null;
  const parsed = parseLiveRefQueryExpr(rawExpr);
  if (!parsed.ok) return null;
  return resolveLiveRef(parsed.query, liveSource);
}

function formatMetricFromLive(
  label: string,
  result: LiveRefResult,
): { readonly value: string; readonly tone: OpenUITone } {
  if (!result.ok) {
    return { value: "暂无实时信号", tone: "warn" };
  }
  const lower = label.toLowerCase();
  const isWorker = lower.includes("worker") || label.includes("工人") || label.includes("活跃");
  const isL2 = lower.includes("l2") || label.includes("拍板") || label.includes("告警");
  const isLane = lower.includes("lane") || label.includes("产线");
  const isElapsed = lower.includes("elapsed") || label.includes("耗时") || label.includes("时长");
  const isRev = lower.includes("rev") || label.includes("版本");
  const isCognition = lower.includes("cognition") || label.includes("认知") || label.includes("判断");
  const isCandidate = lower.includes("candidate") || label.includes("候选");
  const isGate = lower.includes("gate") || label.includes("闸门") || label.includes("事件");

  switch (result.data.kind) {
    case "factory.live": {
      const factories = result.data.factories;
      if (factories.length === 0) return { value: "暂无实时信号", tone: "warn" };
      if (isWorker) {
        const total = factories.reduce((sum, f) => sum + f.activeWorkerCount, 0);
        return { value: String(total), tone: total > 0 ? "info" : "positive" };
      }
      if (isL2) {
        const total = factories.reduce((sum, f) => sum + f.pendingL2Count, 0);
        return { value: String(total), tone: total > 0 ? "warn" : "positive" };
      }
      if (isLane) {
        const total = factories.reduce((sum, f) => sum + f.activeLaneCount, 0);
        return { value: String(total), tone: "info" };
      }
      if (factories.length === 1) {
        return {
          value: factories[0].statusText,
          tone: statusToTone(factories[0].status),
        };
      }
      return { value: `${factories.length} 个工厂`, tone: "info" };
    }
    case "orche.live": {
      const lanes = result.data.lanes;
      if (lanes.length === 0) return { value: "暂无实时信号", tone: "warn" };
      if (isElapsed) {
        return { value: lanes[0].elapsed || "00:00", tone: "info" };
      }
      if (isWorker) {
        const total = lanes.reduce((sum, l) => sum + l.workers.length, 0);
        return { value: String(total), tone: "info" };
      }
      if (isLane) {
        return { value: String(lanes.length), tone: "info" };
      }
      return { value: lanes[0].statusText, tone: statusToTone(lanes[0].status) };
    }
    case "mind.candidates": {
      const minds = result.data.minds;
      if (minds.length === 0) return { value: "暂无实时信号", tone: "warn" };
      if (isCandidate) {
        const total = minds.reduce((sum, m) => sum + m.pendingCandidates.length, 0);
        return { value: String(total), tone: total > 0 ? "warn" : "positive" };
      }
      if (isCognition) {
        const total = minds.reduce((sum, m) => sum + m.cognitionCount, 0);
        return { value: String(total), tone: "info" };
      }
      if (isRev) {
        return { value: `rev ${minds[0].rev}`, tone: "info" };
      }
      return { value: `rev ${minds[0].rev}`, tone: minds[0].liveConnected ? "positive" : "info" };
    }
    case "inbox.pending": {
      const inbox = result.data.inbox;
      if (isGate) {
        return { value: String(inbox.gateEventCount), tone: "info" };
      }
      return {
        value: String(inbox.pendingL2Count),
        tone: inbox.pendingL2Count > 0 ? "warn" : "positive",
      };
    }
    case "view.brief": {
      return {
        value: result.data.summary.statusText,
        tone: result.data.summary.sourceKind === "empty" ? "info" : "positive",
      };
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 1. CanvasBoard                                                             */
/* -------------------------------------------------------------------------- */

export interface CanvasBoardProps {
  readonly surfaceId: string;
  readonly boardId?: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly summary?: string;
  readonly pinned: boolean;
  readonly streaming?: boolean;
  readonly liveRefCount: number;
  readonly warningCount?: number;
  readonly children?: ViewProps["children"];
  readonly onPinToggle?: (nextPinned: boolean) => void;
  readonly onDismiss?: () => void;
}

export function CanvasBoard(props: CanvasBoardProps) {
  return (
    <View
      testID={`openui-board-${props.surfaceId}`}
      class="gap-3 rounded-(--radius-lg) border border-accent bg-surface p-4"
    >
      <View class="flex-row flex-wrap items-start justify-between gap-2 border-b border-edge pb-2.5">
        <View class="min-w-0 flex-1 gap-1">
          <View class="flex-row flex-wrap items-center gap-2">
            <Text class="text-(length:--text-heading) font-semibold text-ink">
              {props.title}
            </Text>
            {props.streaming ? (
              <View
                testID={`openui-streaming-${props.surfaceId}`}
                class="rounded-(--radius-full) border border-accent bg-bubble px-2 py-0.5"
              >
                <Text class="text-(length:--text-label) font-semibold text-accent">
                  流式投影中…
                </Text>
              </View>
            ) : null}
            {props.liveRefCount > 0 ? (
              <View
                testID={`openui-liveref-pill-${props.surfaceId}`}
                class="rounded-(--radius-full) border border-positive bg-surface-raised px-2 py-0.5"
              >
                <Text class="text-(length:--text-label) font-semibold text-positive">
                  Live-Ref · 0 Token
                </Text>
              </View>
            ) : null}
            {props.pinned ? (
              <View
                testID={`openui-pinned-badge-${props.surfaceId}`}
                class="rounded-(--radius-full) border border-warn bg-surface-raised px-2 py-0.5"
              >
                <Text class="text-(length:--text-label) font-semibold text-warn">
                  已钉住
                </Text>
              </View>
            ) : null}
          </View>
          {props.subtitle ? (
            <Text class="text-(length:--text-label) text-ink-dim">
              {props.subtitle}
            </Text>
          ) : null}
          {props.summary ? (
            <Text class="text-(length:--text-label) text-ink-faint">
              {props.summary}
            </Text>
          ) : null}
        </View>

        <View class="flex-row items-center gap-1.5">
          {props.onPinToggle ? (
            <Button
              testID={`openui-pin-${props.surfaceId}`}
              onPress={() => props.onPinToggle?.(!props.pinned)}
              class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-2.5 py-1 ${FOCUS_RING}`}
            >
              <Text class="text-(length:--text-label) font-semibold text-ink">
                {props.pinned ? "取消钉住" : "钉住画布"}
              </Text>
            </Button>
          ) : null}
          {props.onDismiss ? (
            <Button
              testID={`openui-dismiss-${props.surfaceId}`}
              onPress={() => props.onDismiss?.()}
              class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge bg-surface-raised px-2.5 py-1 ${FOCUS_RING}`}
            >
              <Text class="text-(length:--text-label) text-ink-dim">收起</Text>
            </Button>
          ) : null}
        </View>
      </View>

      {(props.warningCount ?? 0) > 0 ? (
        <View
          testID={`openui-warnings-${props.surfaceId}`}
          class="rounded-(--radius-sm) border border-warn bg-surface-raised px-2.5 py-1.5"
        >
          <Text class="text-(length:--text-label) text-warn">
            {`已拦截 ${props.warningCount} 项不安全或越界内容`}
          </Text>
        </View>
      ) : null}

      <View class="flex-col gap-3">{props.children}</View>
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/* 2. SplitGrid                                                               */
/* -------------------------------------------------------------------------- */

export interface SplitGridProps {
  readonly columns?: number;
  readonly narrow?: boolean;
  readonly children?: ViewProps["children"];
}

export function SplitGrid(props: SplitGridProps) {
  const stacked = () => props.narrow === true || props.columns === 1;
  return (
    <View
      testID="openui-split-grid"
      class={stacked() ? "flex-col gap-3" : "flex-row flex-wrap items-stretch gap-3"}
    >
      {props.children}
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/* 3. MetricStrip                                                             */
/* -------------------------------------------------------------------------- */

export interface OpenUIMetricItem {
  readonly label: string;
  readonly value: string | number;
  readonly tone?: OpenUITone;
  readonly queryRef?: string;
}

export interface MetricStripProps {
  readonly items: readonly OpenUIMetricItem[];
  readonly liveSource: LiveRefDataSource;
}

export function MetricStrip(props: MetricStripProps) {
  return (
    <View testID="openui-metric-strip" class="flex-row flex-wrap gap-2">
      {props.items.map((item, idx) => {
        const hasQueryRef = () =>
          typeof item.queryRef === "string" && item.queryRef.trim().length > 0;
        const resolved = () => {
          if (!hasQueryRef()) return null;
          const liveResult = queryLiveRef(item.queryRef, props.liveSource);
          if (liveResult === null) {
            return { value: "暂无实时信号", tone: "warn" as OpenUITone };
          }
          return formatMetricFromLive(item.label, liveResult);
        };
        const displayValue = () => {
          const hit = resolved();
          if (hit !== null) return hit.value;
          return String(item.value);
        };
        const tone = (): OpenUITone => {
          const hit = resolved();
          if (hit !== null) return hit.tone;
          return normalizeTone(item.tone);
        };
        return (
          <View
            testID={`openui-metric-${idx}`}
            class={`min-w-28 flex-1 gap-1 rounded-(--radius-md) border bg-surface-raised px-3 py-2 ${TONE_BORDER_CLASS[tone()]}`}
          >
            <View class="flex-row items-center justify-between gap-1">
              <Text class="text-(length:--text-label) text-ink-faint">
                {item.label}
              </Text>
              {hasQueryRef() ? (
                <Text class="text-(length:--text-label) text-positive">实时</Text>
              ) : null}
            </View>
            <Text class={`text-(length:--text-copy) font-semibold ${TONE_TEXT_CLASS[tone()]}`}>
              {displayValue()}
            </Text>
          </View>
        );
      })}
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/* 4. CompareTable                                                            */
/* -------------------------------------------------------------------------- */

export interface CompareTableProps {
  readonly caption?: string;
  readonly columns: readonly string[];
  readonly rows: readonly (readonly (string | number | boolean)[])[];
}

export function CompareTable(props: CompareTableProps) {
  return (
    <View
      testID="openui-compare-table"
      class="overflow-hidden rounded-(--radius-md) border border-edge bg-surface-raised"
    >
      {props.caption ? (
        <View class="border-b border-edge bg-surface px-3 py-2">
          <Text class="text-(length:--text-label) font-semibold text-ink-dim">
            {props.caption}
          </Text>
        </View>
      ) : null}

      <View class="flex-row border-b border-edge-strong bg-surface px-3 py-2">
        {props.columns.map((col) => (
          <View class="min-w-0 flex-1 pr-2">
            <Text class="text-(length:--text-label) font-semibold text-ink">
              {col}
            </Text>
          </View>
        ))}
      </View>

      {props.rows.map((row, rowIdx) => (
        <View
          class={`flex-row px-3 py-2 ${rowIdx < props.rows.length - 1 ? "border-b border-edge" : ""}`}
        >
          {props.columns.map((_, colIdx) => {
            const cell = row[colIdx];
            const cellText =
              cell === undefined
                ? "—"
                : typeof cell === "boolean"
                  ? cell
                    ? "是"
                    : "否"
                  : String(cell);
            return (
              <View class="min-w-0 flex-1 pr-2">
                <Text class="text-(length:--text-label) text-ink-dim">
                  {cellText}
                </Text>
              </View>
            );
          })}
        </View>
      ))}
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/* 5. DecisionCard (HARDCODED ZERO PRESELECTION)                              */
/* -------------------------------------------------------------------------- */

export interface OpenUIDecisionOption {
  readonly id: string;
  readonly label: string;
  readonly detail: string;
}

export interface DecisionCardProps {
  readonly cardKey: string;
  readonly cardId?: string;
  readonly bundle?: string;
  readonly title: string;
  readonly action: string;
  readonly target: string;
  readonly scope: string;
  readonly risk: string;
  readonly reversible: string;
  readonly tone?: "attention" | "blocked";
  readonly options: readonly OpenUIDecisionOption[];
  readonly liveSource: LiveRefDataSource;
  readonly selectedOptionId?: string | null;
  readonly onSelectOption?: (cardKey: string, optionId: string) => void;
  readonly onConfirm: (payload: {
    readonly cardId: string;
    readonly bundle?: string;
    readonly optionId: string;
    readonly humanConfirmed: true;
    readonly source: "owner_click";
  }) => void;
}

function DecisionSpecRow(props: { readonly label: string; readonly value: string }) {
  return (
    <View class="flex-row items-start gap-2">
      <Text class="w-16 shrink-0 text-(length:--text-label) text-ink-faint">
        {props.label}
      </Text>
      <Text class="min-w-0 flex-1 text-(length:--text-label) text-ink-dim">
        {props.value}
      </Text>
    </View>
  );
}

export function DecisionCard(props: DecisionCardProps) {
  // Strictly starts at null — ZERO preselection fallback anywhere.
  const localSelection = signal<string | null>(null);

  const effectiveCardId = () => props.cardId ?? props.cardKey;
  const matchingLiveCard = (): L2DecisionCardItem | null => {
    const targetId = effectiveCardId();
    const pool = props.liveSource.allL2Cards ?? props.liveSource.pendingL2Cards;
    return pool.find((card) => card.id === targetId) ?? null;
  };
  const isResolved = () => {
    const live = matchingLiveCard();
    return live !== null && live.resolvedOptionId !== null;
  };
  const resolvedLabel = () => {
    const live = matchingLiveCard();
    if (live === null || live.resolvedOptionId === null) return "";
    return (
      live.options.find((opt) => opt.id === live.resolvedOptionId)?.label ??
      props.options.find((opt) => opt.id === live.resolvedOptionId)?.label ??
      live.resolvedOptionId
    );
  };
  const selectedId = (): string | null => {
    if (props.onSelectOption) {
      return props.selectedOptionId ?? null;
    }
    return localSelection();
  };
  const isBlocked = () => props.tone === "blocked";
  const borderClass = () => {
    if (isResolved()) return "border-positive";
    return isBlocked() ? "border-danger" : "border-warn";
  };
  const badgeText = () => {
    if (isResolved()) return "✓ 已记录拍板";
    return isBlocked() ? "L2 待拍板 · 阻塞" : "L2 待拍板 · 需确认";
  };
  const badgeTextClass = () => {
    if (isResolved()) return "text-positive";
    return isBlocked() ? "text-danger" : "text-warn";
  };

  function handleSelect(optionId: string): void {
    if (isResolved()) return;
    if (props.onSelectOption) {
      props.onSelectOption(props.cardKey, optionId);
    } else {
      localSelection.set(optionId);
    }
  }

  function handleConfirm(): void {
    if (isResolved()) return;
    const picked = selectedId();
    if (picked === null) return;
    props.onConfirm({
      cardId: effectiveCardId(),
      ...(props.bundle ? { bundle: props.bundle } : {}),
      optionId: picked,
      humanConfirmed: true,
      source: "owner_click",
    });
  }

  return (
    <View
      testID={`openui-decision-card-${effectiveCardId()}`}
      class={`gap-2.5 rounded-(--radius-md) border bg-surface-raised p-3 ${borderClass()}`}
    >
      <View class="flex-row items-center justify-between gap-2">
        <View class={`rounded-(--radius-full) border bg-surface px-2 py-0.5 ${borderClass()}`}>
          <Text class={`text-(length:--text-label) font-semibold ${badgeTextClass()}`}>
            {badgeText()}
          </Text>
        </View>
        {matchingLiveCard() ? (
          <Text class="text-(length:--text-label) text-positive">Live-Ref</Text>
        ) : null}
      </View>

      <Text class="text-(length:--text-copy) font-semibold text-ink">
        {props.title}
      </Text>

      <View class="gap-1 rounded-(--radius-sm) border border-edge bg-surface p-2">
        <DecisionSpecRow label="动作" value={props.action} />
        <DecisionSpecRow label="目标" value={props.target} />
        <DecisionSpecRow label="范围" value={props.scope} />
        <DecisionSpecRow label="风险" value={props.risk} />
        <DecisionSpecRow label="可逆替代" value={props.reversible} />
      </View>

      {isResolved() ? (
        <View
          testID={`openui-decision-resolved-${effectiveCardId()}`}
          class="gap-1 rounded-(--radius-sm) border border-positive bg-surface px-3 py-2"
        >
          <Text class="text-(length:--text-label) font-semibold text-positive">
            {`决策记录（${matchingLiveCard()?.resolvedAt ?? "已记录"}）：已选「${resolvedLabel()}」`}
          </Text>
          <Text class="text-(length:--text-label) text-ink-dim">
            已由实时状态同步确认，无需重复拍板。
          </Text>
        </View>
      ) : (
        <View class="gap-2">
          <View
            testID={`openui-decision-options-${effectiveCardId()}`}
            role="radiogroup"
            accessibilityLabel={props.title}
            class="gap-1.5"
          >
            {props.options.map((opt) => {
              const isPicked = () => selectedId() === opt.id;
              return (
                <Button
                  testID={`openui-decision-option-${effectiveCardId()}-${opt.id}`}
                  role="radio"
                  accessibilityState={{ checked: isPicked() }}
                  onPress={() => handleSelect(opt.id)}
                  class={`min-h-8 w-full flex-row items-start gap-2 rounded-(--radius-sm) border px-2.5 py-2 text-left ${FOCUS_RING} ${
                    isPicked() ? "border-accent bg-bubble" : "border-edge bg-surface"
                  }`}
                >
                  <View
                    class={`mt-1 h-3 w-3 shrink-0 rounded-(--radius-full) border ${
                      isPicked() ? "border-accent bg-accent" : "border-edge-strong bg-surface-raised"
                    }`}
                  />
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="text-(length:--text-label) font-semibold text-ink">
                      {opt.label}
                    </Text>
                    <Text class="text-(length:--text-label) text-ink-faint">
                      {opt.detail}
                    </Text>
                  </View>
                </Button>
              );
            })}
          </View>

          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-(length:--text-label) text-ink-faint">无预选默认项</Text>
            <Button
              testID={`openui-decision-confirm-${effectiveCardId()}`}
              disabled={selectedId() === null}
              onPress={handleConfirm}
              class={`min-h-8 items-center justify-center rounded-(--radius-sm) bg-accent px-3 py-1 disabled:opacity-40 ${FOCUS_RING}`}
            >
              <Text class="text-(length:--text-label) font-semibold text-primary-ink">
                确认拍板
              </Text>
            </Button>
          </View>
        </View>
      )}
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/* 6. FactoryLiveCard                                                         */
/* -------------------------------------------------------------------------- */

export interface FactoryLiveCardProps {
  readonly factoryId?: string;
  readonly laneId?: string;
  readonly title?: string;
  readonly note?: string;
  readonly queryRef?: string;
  readonly liveSource: LiveRefDataSource;
}

export function FactoryLiveCard(props: FactoryLiveCardProps) {
  const effectiveQuery = () => {
    if (typeof props.queryRef === "string" && props.queryRef.trim().length > 0) {
      return props.queryRef;
    }
    const qs: string[] = [];
    if (props.factoryId) qs.push(`factoryId=${encodeURIComponent(props.factoryId)}`);
    if (props.laneId) qs.push(`laneId=${encodeURIComponent(props.laneId)}`);
    const suffix = qs.length > 0 ? `?${qs.join("&")}` : "";
    return props.laneId ? `orche.live${suffix}` : `factory.live${suffix}`;
  };

  const primaryResult = () => queryLiveRef(effectiveQuery(), props.liveSource);
  const orcheResult = () => {
    const qs: string[] = [];
    if (props.factoryId) qs.push(`factoryId=${encodeURIComponent(props.factoryId)}`);
    if (props.laneId) qs.push(`laneId=${encodeURIComponent(props.laneId)}`);
    const suffix = qs.length > 0 ? `?${qs.join("&")}` : "";
    return queryLiveRef(`orche.live${suffix}`, props.liveSource);
  };

  const heading = () => props.title ?? (props.factoryId ? `工厂实时 · ${props.factoryId}` : "工厂实时态势");

  return (
    <View
      testID={`openui-factory-live-${props.factoryId ?? "all"}`}
      class="min-w-56 flex-1 gap-2 rounded-(--radius-md) border border-edge bg-surface-raised p-3"
    >
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-(length:--text-copy) font-semibold text-ink">
          {heading()}
        </Text>
        <View class="rounded-(--radius-full) border border-positive bg-surface px-2 py-0.5">
          <Text class="text-(length:--text-label) font-semibold text-positive">
            Live-Ref
          </Text>
        </View>
      </View>

      {(() => {
        const res = primaryResult();
        if (res === null || !res.ok) {
          return (
            <View class="rounded-(--radius-sm) border border-warn bg-surface px-2.5 py-2">
              <Text class="text-(length:--text-label) text-warn">暂无实时信号</Text>
            </View>
          );
        }
        if (res.data.kind === "orche.live") {
          const lanes = res.data.lanes;
          if (lanes.length === 0) {
            return (
              <View class="rounded-(--radius-sm) border border-warn bg-surface px-2.5 py-2">
                <Text class="text-(length:--text-label) text-warn">暂无实时信号</Text>
              </View>
            );
          }
          return (
            <View class="gap-1.5">
              {lanes.map((lane) => {
                const tone = statusToTone(lane.status);
                return (
                  <View
                    class={`gap-1 rounded-(--radius-sm) border bg-surface px-2.5 py-2 ${TONE_BORDER_CLASS[tone]}`}
                  >
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="text-(length:--text-label) font-semibold text-ink">
                        {lane.title}
                      </Text>
                      <Text class={`text-(length:--text-label) font-semibold ${TONE_TEXT_CLASS[tone]}`}>
                        {lane.statusText}
                      </Text>
                    </View>
                    <Text class="text-(length:--text-label) text-ink-faint">
                      {`活跃 Worker ${lane.workers.length} · 已耗时 ${lane.elapsed}`}
                    </Text>
                  </View>
                );
              })}
            </View>
          );
        }
        if (res.data.kind === "factory.live") {
          const factories = res.data.factories;
          if (factories.length === 0) {
            return (
              <View class="rounded-(--radius-sm) border border-warn bg-surface px-2.5 py-2">
                <Text class="text-(length:--text-label) text-warn">暂无实时信号</Text>
              </View>
            );
          }
          const lanesByFactory = new Map<string, readonly { readonly title: string; readonly elapsed: string; readonly statusText: string }[]>();
          const oRes = orcheResult();
          if (oRes !== null && oRes.ok && oRes.data.kind === "orche.live") {
            for (const lane of oRes.data.lanes) {
              const existing = lanesByFactory.get(lane.factoryId) ?? [];
              lanesByFactory.set(lane.factoryId, [
                ...existing,
                { title: lane.title, elapsed: lane.elapsed, statusText: lane.statusText },
              ]);
            }
          }
          return (
            <View class="gap-1.5">
              {factories.map((factory) => {
                const tone = statusToTone(factory.status);
                const factoryLanes = lanesByFactory.get(factory.factoryId) ?? [];
                const leadElapsed = factoryLanes.length > 0 ? factoryLanes[0].elapsed : null;
                return (
                  <View
                    class={`gap-1 rounded-(--radius-sm) border bg-surface px-2.5 py-2 ${TONE_BORDER_CLASS[tone]}`}
                  >
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="text-(length:--text-label) font-semibold text-ink">
                        {factory.name}
                      </Text>
                      <Text class={`text-(length:--text-label) font-semibold ${TONE_TEXT_CLASS[tone]}`}>
                        {factory.statusText}
                      </Text>
                    </View>
                    <Text class="text-(length:--text-label) text-ink-dim">
                      {`产线 ${factory.activeLaneCount} · 活跃 Worker ${factory.activeWorkerCount} · 待拍板 L2 ${factory.pendingL2Count}`}
                    </Text>
                    {leadElapsed ? (
                      <Text class="text-(length:--text-label) text-ink-faint">
                        {`当前主线已耗时 ${leadElapsed}`}
                      </Text>
                    ) : null}
                  </View>
                );
              })}
            </View>
          );
        }
        return (
          <View class="rounded-(--radius-sm) border border-warn bg-surface px-2.5 py-2">
            <Text class="text-(length:--text-label) text-warn">暂无实时信号</Text>
          </View>
        );
      })()}

      {props.note ? (
        <Text class="text-(length:--text-label) text-ink-faint">{props.note}</Text>
      ) : null}
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/* 7. ArtifactLink                                                            */
/* -------------------------------------------------------------------------- */

export interface ArtifactLinkProps {
  readonly label: string;
  readonly targetType: "mstar_view" | "mind";
  readonly factoryId?: string;
  readonly nodeId?: string;
  readonly path?: string;
  readonly planId?: string;
  readonly onAction: (action: SafeOpenUIAction) => void;
}

export function ArtifactLink(props: ArtifactLinkProps) {
  const defaultLabel = () =>
    props.targetType === "mind" ? "查看项目心智" : "在浏览器打开 MStar View";
  const displayLabel = () =>
    props.label.trim().length > 0 ? props.label : defaultLabel();

  function handlePress(): void {
    const rawAction: RawOpenUIActionInput =
      props.targetType === "mind"
        ? {
            action: "inspect_mind",
            label: displayLabel(),
            params: props.factoryId ? { factoryId: props.factoryId } : {},
          }
        : {
            action: "open_mstar_view",
            label: displayLabel(),
            params: {
              ...(props.factoryId ? { factoryId: props.factoryId } : {}),
              ...(props.nodeId ? { nodeId: props.nodeId } : {}),
              ...(props.path ? { path: props.path } : {}),
              ...(props.planId ? { planId: props.planId } : {}),
            },
          };
    const checked = validateOpenUIAction(rawAction, "ArtifactLink");
    if (!checked.ok) return;
    props.onAction(checked.value);
  }

  return (
    <Button
      testID={`openui-artifact-link-${props.targetType}`}
      onPress={handlePress}
      class={`min-h-8 flex-row items-center justify-between gap-2 rounded-(--radius-sm) border border-accent bg-bubble px-3 py-1.5 ${FOCUS_RING}`}
    >
      <Text class="text-(length:--text-label) font-semibold text-accent">
        {displayLabel()}
      </Text>
      <Text class="text-(length:--text-label) text-accent">↗</Text>
    </Button>
  );
}

/* -------------------------------------------------------------------------- */
/* 8. Checklist                                                               */
/* -------------------------------------------------------------------------- */

export interface OpenUIChecklistItem {
  readonly label: string;
  readonly status: OpenUIChecklistStatus;
  readonly detail?: string;
}

export interface ChecklistProps {
  readonly title?: string;
  readonly items: readonly OpenUIChecklistItem[];
}

export function Checklist(props: ChecklistProps) {
  return (
    <View
      testID="openui-checklist"
      class="gap-2 rounded-(--radius-md) border border-edge bg-surface-raised p-3"
    >
      {props.title ? (
        <Text class="text-(length:--text-copy) font-semibold text-ink">
          {props.title}
        </Text>
      ) : null}
      <View class="gap-1.5">
        {props.items.map((item) => {
          const st = normalizeChecklistStatus(item.status);
          return (
            <View
              class={`flex-row items-start gap-2 rounded-(--radius-sm) border bg-surface px-2.5 py-2 ${CHECKLIST_BORDER[st]}`}
            >
              <Text class={`w-4 shrink-0 text-(length:--text-label) font-semibold ${CHECKLIST_TONE_TEXT[st]}`}>
                {CHECKLIST_GLYPH[st]}
              </Text>
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-(length:--text-label) font-semibold text-ink">
                  {item.label}
                </Text>
                {item.detail ? (
                  <Text class="text-(length:--text-label) text-ink-faint">
                    {item.detail}
                  </Text>
                ) : null}
              </View>
            </View>
          );
        })}
      </View>
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/* 9. Timeline                                                                */
/* -------------------------------------------------------------------------- */

export interface OpenUITimelineItem {
  readonly at: string;
  readonly label: string;
  readonly detail?: string;
  readonly tone?: OpenUITone;
}

export interface TimelineProps {
  readonly title?: string;
  readonly items: readonly OpenUITimelineItem[];
}

export function Timeline(props: TimelineProps) {
  return (
    <View
      testID="openui-timeline"
      class="gap-2 rounded-(--radius-md) border border-edge bg-surface-raised p-3"
    >
      {props.title ? (
        <Text class="text-(length:--text-copy) font-semibold text-ink">
          {props.title}
        </Text>
      ) : null}
      <View class="gap-2">
        {props.items.map((item, idx) => {
          const tone = normalizeTone(item.tone);
          const isLast = idx === props.items.length - 1;
          return (
            <View class="flex-row items-start gap-2.5">
              <View class="w-3 shrink-0 items-center pt-1">
                <View class={`h-2.5 w-2.5 rounded-(--radius-full) ${TONE_DOT_CLASS[tone]}`} />
                {!isLast ? <View class="mt-1 h-4 w-0.5 bg-edge-strong" /> : null}
              </View>
              <View class="min-w-0 flex-1 gap-0.5">
                <View class="flex-row flex-wrap items-center gap-2">
                  <Text class="text-(length:--text-label) font-semibold text-ink">
                    {item.label}
                  </Text>
                  <Text class="text-(length:--text-label) text-ink-faint">
                    {item.at}
                  </Text>
                </View>
                {item.detail ? (
                  <Text class="text-(length:--text-label) text-ink-dim">
                    {item.detail}
                  </Text>
                ) : null}
              </View>
            </View>
          );
        })}
      </View>
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/* 10. MindCandidateCard                                                      */
/* -------------------------------------------------------------------------- */

export interface MindCandidateCardProps {
  readonly factoryId?: string;
  readonly title?: string;
  readonly queryRef?: string;
  readonly liveSource: LiveRefDataSource;
  readonly onAction: (action: SafeOpenUIAction) => void;
}

export function MindCandidateCard(props: MindCandidateCardProps) {
  const effectiveQuery = () => {
    if (typeof props.queryRef === "string" && props.queryRef.trim().length > 0) {
      return props.queryRef;
    }
    return props.factoryId
      ? `mind.candidates?factoryId=${encodeURIComponent(props.factoryId)}`
      : "mind.candidates";
  };

  const result = () => queryLiveRef(effectiveQuery(), props.liveSource);
  const heading = () => props.title ?? "项目心智与待归并候选";

  function handleInspect(factoryId?: string): void {
    const checked = validateOpenUIAction(
      {
        action: "inspect_mind",
        label: "查看项目心智",
        params: factoryId ? { factoryId } : {},
      },
      "ArtifactLink",
    );
    if (!checked.ok) return;
    props.onAction(checked.value);
  }

  return (
    <View
      testID={`openui-mind-card-${props.factoryId ?? "all"}`}
      class="min-w-56 flex-1 gap-2 rounded-(--radius-md) border border-edge bg-surface-raised p-3"
    >
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-(length:--text-copy) font-semibold text-ink">
          {heading()}
        </Text>
        <View class="rounded-(--radius-full) border border-positive bg-surface px-2 py-0.5">
          <Text class="text-(length:--text-label) font-semibold text-positive">
            Live-Ref
          </Text>
        </View>
      </View>

      {(() => {
        const res = result();
        if (res === null || !res.ok || res.data.kind !== "mind.candidates" || res.data.minds.length === 0) {
          return (
            <View class="rounded-(--radius-sm) border border-warn bg-surface px-2.5 py-2">
              <Text class="text-(length:--text-label) text-warn">暂无实时信号</Text>
            </View>
          );
        }
        return (
          <View class="gap-2">
            {res.data.minds.map((mind) => (
              <View class="gap-1.5 rounded-(--radius-sm) border border-edge bg-surface px-2.5 py-2">
                <View class="flex-row flex-wrap items-center justify-between gap-2">
                  <Text class="text-(length:--text-label) font-semibold text-ink">
                    {mind.label}
                  </Text>
                  <Text
                    class={`text-(length:--text-label) font-semibold ${
                      mind.liveConnected ? "text-positive" : "text-ink-faint"
                    }`}
                  >
                    {mind.liveConnected ? "已连接" : "会话视图"}
                  </Text>
                </View>
                <Text class="text-(length:--text-label) text-ink-dim">
                  {`rev ${mind.rev} · 生效判断 ${mind.cognitionCount} 条 · 待归并候选 ${mind.pendingCandidates.length} 条`}
                </Text>
                {mind.pendingCandidates.length > 0 ? (
                  <View class="gap-1 pt-0.5">
                    {mind.pendingCandidates.map((cand) => (
                      <View class="rounded-(--radius-sm) border border-warn bg-surface-raised px-2 py-1">
                        <Text class="text-(length:--text-label) text-warn">
                          {`[${cand.kind} · ${cand.source}] ${cand.text}`}
                        </Text>
                      </View>
                    ))}
                  </View>
                ) : (
                  <Text class="text-(length:--text-label) text-ink-faint">
                    暂无待归并候选
                  </Text>
                )}
              </View>
            ))}
          </View>
        );
      })()}

      <View class="flex-row justify-end">
        <Button
          testID={`openui-mind-inspect-${props.factoryId ?? "all"}`}
          onPress={() => handleInspect(props.factoryId)}
          class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-accent bg-bubble px-3 py-1 ${FOCUS_RING}`}
        >
          <Text class="text-(length:--text-label) font-semibold text-accent">
            查看项目心智
          </Text>
        </Button>
      </View>
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/* 11. Callout                                                                */
/* -------------------------------------------------------------------------- */

export interface CalloutProps {
  readonly tone?: OpenUITone;
  readonly title?: string;
  readonly body: string;
}

export function Callout(props: CalloutProps) {
  const tone = () => normalizeTone(props.tone);
  return (
    <View
      testID={`openui-callout-${tone()}`}
      class={`gap-1 rounded-(--radius-md) border p-3 ${TONE_WRAP_CLASS[tone()]}`}
    >
      {props.title ? (
        <Text class={`text-(length:--text-label) font-semibold ${TONE_TEXT_CLASS[tone()]}`}>
          {props.title}
        </Text>
      ) : null}
      <Text class="text-(length:--text-label) text-ink">{props.body}</Text>
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/* 12. ActionBar (defense-in-depth re-validation against ActionBar origin)    */
/* -------------------------------------------------------------------------- */

export interface ActionBarProps {
  readonly actions: readonly (SafeOpenUIAction | RawOpenUIActionInput)[];
  readonly onAction: (action: SafeOpenUIAction) => void;
}

export function ActionBar(props: ActionBarProps) {
  // Defense-in-depth: re-validate every action at render time so a hardcoded
  // optionId on decide_l2 can NEVER render inside an ActionBar.
  const validatedActions = (): readonly SafeOpenUIAction[] => {
    const out: SafeOpenUIAction[] = [];
    for (const item of props.actions) {
      const check = validateOpenUIAction(item as RawOpenUIActionInput, "ActionBar");
      if (!check.ok) continue;
      out.push(check.value);
    }
    return out;
  };

  return validatedActions().length === 0 ? null : (
    <View testID="openui-action-bar" class="flex-row flex-wrap items-center gap-2">
      {validatedActions().map((act, idx) => {
        const tone = act.tone;
        const wrapClass = tone ? ACTION_BUTTON_WRAP[tone] : DEFAULT_ACTION_BAR_TONE;
        const textClass = tone ? ACTION_BUTTON_TEXT[tone] : "text-ink";
        return (
          <Button
            testID={`openui-action-${act.action}-${idx}`}
            onPress={() => props.onAction(act)}
            class={`min-h-8 items-center justify-center rounded-(--radius-sm) border px-3 py-1 ${FOCUS_RING} ${wrapClass}`}
          >
            <Text class={`text-(length:--text-label) font-semibold ${textClass}`}>
              {act.label}
            </Text>
          </Button>
        );
      })}
    </View>
  );
}
