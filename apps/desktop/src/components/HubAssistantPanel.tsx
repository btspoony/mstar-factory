import { Scroll, Text, View, createMotion, effect, keymap, signal, untracked, type InputRef, type ViewRef } from "nsh";
import { Button, Input } from "nsh/base";
import { stripMstarIntentBlock } from "../console-state-copy";
import type { SceneActorAdoptionMode, SceneActorState } from "./scene-ir-contract";
import {
  MAX_ASSISTANT_NAME_LENGTH,
  normalizeAssistantName,
  type HubGateEventLine,
  type DispatchReceiptView,
  type HubL1BriefMessage,
  type HubUserMessage,
  type L2DecisionCardItem,
} from "../console-state-v3";
import { L2DecisionCard } from "./L2DecisionCard";
import { DecorativeGlyph } from "./ui-primitives";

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

export type HubTimelineItem =
  | { readonly kind: "user"; readonly at: string; readonly sortAtMs?: number; readonly message: HubAssistantUserItem }
  | { readonly kind: "l1"; readonly at: string; readonly sortAtMs?: number; readonly message: HubAssistantL1Item }
  | { readonly kind: "l2"; readonly at: string; readonly sortAtMs?: number; readonly card: L2DecisionCardItem }
  | {
      readonly kind: "snapshot";
      readonly at: string;
      readonly sortAtMs?: number;
      readonly id: string;
      readonly title?: string;
      readonly text?: string;
      readonly lines?: readonly string[];
    };

export interface AliasCandidate {
  readonly alias: string;
  readonly id?: string;
  readonly duty?: string;
  readonly adoptionMode?: SceneActorAdoptionMode;
  readonly state?: SceneActorState;
  readonly takingOver?: boolean;
  readonly repoDisplayName?: string;
  readonly machineId?: string;
  readonly workspaceLabel?: string;
}

export type RouteNoticeKind = "direct" | "unadopted" | "taking_over" | "unknown" | "ambiguous" | "send_failed";

export interface RouteFeedback {
  readonly kind: RouteNoticeKind;
  readonly alias?: string;
  readonly actorId?: string;
  readonly code?: string;
  readonly title?: string;
  readonly text?: string;
  readonly suggestions?: readonly string[];
  readonly seq?: number;
}

/** Formats a composer draft for `@alias ` insertion or follow-up fill (shared with Task 6). */
export function formatMentionDraft(alias: string, tail = ""): string {
  const cleanTail = tail.trim();
  return cleanTail === "" ? `@${bareAliasName(alias)} ` : `@${bareAliasName(alias)} ${cleanTail} `;
}

function bareAliasName(alias: string): string {
  return alias.trim().replace(/^@+/, "");
}

interface MentionToken {
  readonly start: number;
  readonly query: string;
}

function mentionTokenAt(text: string, cursor: number): MentionToken | null {
  const match = /(?:^|\s)@([a-z0-9_-]*)$/i.exec(text.slice(0, cursor));
  if (match === null) return null;
  const query = match[1] ?? "";
  return { start: cursor - query.length - 1, query };
}

/** Replaces the active `@query` token at `cursor` and returns the caret right after it. */
export function insertMentionAt(
  draft: string,
  cursor: number,
  alias: string,
): { readonly text: string; readonly cursor: number } {
  const clamped = Math.max(0, Math.min(cursor, draft.length));
  let token = mentionTokenAt(draft, clamped);
  if (token === null && clamped > 0 && /\s/.test(draft[clamped - 1] ?? "")) {
    token = mentionTokenAt(draft, clamped - 1);
  }
  const bare = bareAliasName(alias);
  if (token === null || bare === "") return { text: draft, cursor: clamped };
  const inserted = `@${bare} `;
  const tokenEnd = token.start + token.query.length + 1;
  return {
    text: draft.slice(0, token.start) + inserted + draft.slice(tokenEnd),
    cursor: token.start + inserted.length + Math.max(0, clamped - tokenEnd),
  };
}

function candidateBadge(candidate: AliasCandidate): { text: string; badgeClass: string; textClass: string } {
  if (candidate.takingOver || candidate.state === "taking_over") {
    return { text: "接管中", badgeClass: "border-warn", textClass: "text-warn" };
  }
  if (candidate.adoptionMode === "readonly_external") {
    return { text: "只读", badgeClass: "border-edge-strong", textClass: "text-ink-dim" };
  }
  if (candidate.adoptionMode === "adopted_external") {
    return { text: "已认领", badgeClass: "border-positive", textClass: "text-positive" };
  }
  return { text: "受管", badgeClass: "border-accent", textClass: "text-accent" };
}

function candidateDotClass(candidate: AliasCandidate): string {
  if (candidate.takingOver || candidate.state === "taking_over") return "bg-warn";
  if (candidate.state === "working") return "bg-positive";
  if (candidate.state === "waiting_decision") return "bg-warn";
  if (candidate.state === "blocked") return "bg-danger";
  return "bg-ink-faint";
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
  readonly highlightSeq?: number;
  readonly quickChips?: readonly string[];
  readonly detailMode?: boolean;
  readonly connectionState?: "online" | "degraded" | "offline";
  readonly focusComposerSeq?: number;
  readonly hint?: { readonly kind: "info" | "ok" | "warn"; readonly icon: string; readonly text: string };
  readonly timeline?: readonly HubTimelineItem[];
  readonly onRename: (nextName: string) => void;
  readonly onOpenSettings: () => void;
  readonly onOpenContextModal: () => void;
  readonly onSelectL2Option: (cardId: string, optionId: string) => void;
  readonly onConfirmL2: (cardId: string) => void;
  readonly onRetryL2?: (cardId: string) => void;
  readonly dispatchReceipt?: DispatchReceiptView | null;
  readonly onJumpNode: (nodeId: string) => void;
  readonly onJumpSurface?: (surfaceId: string) => void;
  readonly onChangeDraft: (text: string) => void;
  readonly onSend: () => void;
  readonly onCancel?: () => void;
  readonly onQuickChip?: (text: string) => void;
  /** Candidates projected from SceneActorIR by the host (Task 6). */
  readonly aliasCandidates?: readonly AliasCandidate[];
  /** Called with the bare alias (no leading `@`) after a mention is inserted. */
  readonly onMentionSelect?: (alias: string) => void;
  readonly routeNotice?: RouteFeedback;
  /** Inline claim-and-send for a readonly external target; receives bare alias. */
  readonly onAdoptAndSend?: (alias: string) => void;
  /** Follow-up fill callback; receives bare alias. */
  readonly onFollowUpAlias?: (alias: string) => void;
}

const focusRing = "focus-visible:ring-2 focus-visible:ring-focus";

function timeSortKey(at: string | undefined): number {
  if (!at || at.trim() === "") return Number.POSITIVE_INFINITY;
  const clock = /(\d{1,2}):(\d{2})/.exec(at);
  if (clock !== null) return Number(clock[1]) * 60 + Number(clock[2]);
  const parsed = Date.parse(at);
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

function timelineSortKey(item: HubTimelineItem): number {
  const exactMs =
    item.sortAtMs ??
    (item.kind === "user" || item.kind === "l1"
      ? item.message.sortAtMs
      : item.kind === "l2"
        ? item.card.sortAtMs
        : undefined);
  if (exactMs !== undefined && Number.isFinite(exactMs)) return exactMs;
  return timeSortKey(item.at);
}

function orderedTimeline(items: readonly HubTimelineItem[]): readonly HubTimelineItem[] {
  return items
    .map((item, index) => ({ item, index, key: timelineSortKey(item) }))
    .sort((a, b) => (a.key !== b.key ? a.key - b.key : a.index - b.index))
    .map((entry) => entry.item);
}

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
  const composerFocused = signal(false);
  let composerInput: InputRef | null = null;
  let lastFocusSeq = untracked(() => props.focusComposerSeq ?? 0);
  const connectionDot = () => {
    const connection = props.connectionState ?? "online";
    if (connection === "online") return { class: "bg-positive", label: "在线" };
    if (connection === "degraded") return { class: "bg-warn", label: "部分功能受限" };
    return { class: "bg-danger", label: "未连接" };
  };

  const focusComposer = () => {
    composerInput?.focus();
  };
  // Focus immediately and once more after the native press/commit settles so removing
  // the pressed confirm button cannot take keyboard focus back away.
  const restoreComposerFocus = () => {
    focusComposer();
    setTimeout(() => focusComposer(), 0);
  };
  effect(() => () => {
    composerInput = null;
  });

  effect(() => {
    const seq = props.focusComposerSeq ?? 0;
    if (seq === 0 || seq === lastFocusSeq) return;
    lastFocusSeq = seq;
    restoreComposerFocus();
    const end = untracked(() => props.draft.length);
    setTimeout(() => {
      composerInput?.setSelection(end, end);
      cursorPos.set(end);
    }, 0);
  });

  const detailMode = () => props.detailMode === true;

  const cursorPos = signal<number | null>(null);
  const mentionIndex = signal(0);
  const dismissedToken = signal<string | null>(null);
  const candidateRefs = new Map<string, ViewRef>();
  const l2CardRefs = new Map<string, ViewRef>();
  let lastL2Reveal: { readonly seq: number; readonly id: string | null } | null = null;
  const routePulseMotion = createMotion();

  const composerCursor = () => Math.min(cursorPos() ?? props.draft.length, props.draft.length);
  const mentionToken = (): MentionToken | null =>
    mentionTokenAt(props.draft, composerCursor());
  const mentionItems = (): readonly AliasCandidate[] => {
    const token = mentionToken();
    if (token === null) return [];
    const query = token.query.toLowerCase();
    return (props.aliasCandidates ?? []).filter((candidate) => {
      const alias = bareAliasName(candidate.alias).toLowerCase();
      return (
        query === "" ||
        alias.includes(query) ||
        (candidate.duty ?? "").toLowerCase().includes(query) ||
        (candidate.id ?? "").toLowerCase().includes(query)
      );
    });
  };
  const activeMentionIndex = () => {
    const items = mentionItems();
    if (items.length === 0) return 0;
    return Math.min(mentionIndex(), items.length - 1);
  };
  const mentionOpen = () => {
    const token = mentionToken();
    return (
      token !== null &&
      mentionItems().length > 0 &&
      dismissedToken() !== `${token.start}:${token.query}`
    );
  };

  const insertMention = (candidate: AliasCandidate) => {
    const bare = bareAliasName(candidate.alias);
    if (bare === "" || mentionToken() === null) return;
    const result = insertMentionAt(props.draft, composerCursor(), bare);
    cursorPos.set(result.cursor);
    mentionIndex.set(0);
    props.onChangeDraft(result.text);
    restoreComposerFocus();
    setTimeout(() => {
      composerInput?.setSelection(result.cursor, result.cursor);
    }, 0);
    props.onMentionSelect?.(bare);
  };

  const moveMention = (delta: number) => {
    const length = mentionItems().length;
    if (length === 0) return;
    mentionIndex.set((activeMentionIndex() + delta + length) % length);
  };

  effect(() => {
    if (!mentionOpen()) return;
    const active = mentionItems()[activeMentionIndex()];
    if (active === undefined) return;
    candidateRefs.get(bareAliasName(active.alias))?.reveal({ vertical: "nearest", animated: false });
  });

  effect(() => {
    const seq = props.highlightSeq ?? 0;
    const id = props.highlightedL2Id ?? null;
    const previous = lastL2Reveal;
    lastL2Reveal = { seq, id };
    if (id === null) return;
    if (previous !== null && previous.seq === seq && previous.id === id) return;
    l2CardRefs.get(id)?.reveal({ vertical: "nearest", animated: false });
  });
  effect(() => () => {
    l2CardRefs.clear();
  });

  effect(() => {
    if (props.routeNotice?.kind !== "direct") return;
    void routePulseMotion.play("pulse");
  });
  effect(() => () => routePulseMotion.stop());

  effect(() => {
    if (!mentionOpen()) return;
    return keymap.bind(
      {
        up: () => moveMention(-1),
        down: () => moveMention(1),
        enter: () => {
          const candidate = mentionItems()[activeMentionIndex()];
          if (candidate !== undefined) insertMention(candidate);
        },
        escape: () => {
          const token = mentionToken();
          if (token !== null) dismissedToken.set(`${token.start}:${token.query}`);
        },
      },
      { when: "always" },
    );
  });

  const fillComposer = (text: string) => {
    props.onChangeDraft(text);
    cursorPos.set(text.length);
    restoreComposerFocus();
    setTimeout(() => {
      composerInput?.setSelection(text.length, text.length);
    }, 0);
  };

  const followUpAlias = (bare: string) => {
    if (props.onFollowUpAlias !== undefined) props.onFollowUpAlias(bare);
    else fillComposer(formatMentionDraft(bare, "跟进"));
  };

  const renderDispatchReceipt = () => {
    const receipt = props.dispatchReceipt;
    if (receipt == null) return null;
    const toneClass =
      receipt.kind === "success"
        ? "border-accent bg-bubble"
        : receipt.kind === "pending"
          ? "border-edge-strong bg-surface"
          : receipt.kind === "blocked"
            ? "border-warn bg-surface"
            : "border-danger bg-surface";
    return (
      <View testID="dispatch-receipt" accessibilityLiveRegion="polite" class={`gap-1 rounded-(--radius-md) border px-2.5 py-2 ${toneClass}`}>
        <Text testID="dispatch-receipt-title" class="text-(length:--text-label) font-semibold text-ink">{receipt.title}</Text>
        <Text testID="dispatch-receipt-text" class="text-(length:--text-label) text-ink-dim">{receipt.text}</Text>
        {detailMode() && receipt.code !== undefined ? (
          <Text testID="dispatch-receipt-code" class="text-(length:--text-label) text-ink-faint">{receipt.code}</Text>
        ) : null}
      </View>
    );
  };

  const renderRouteNotice = () => {
    const notice = props.routeNotice;
    if (notice === undefined) return null;
    const bare = bareAliasName(notice.alias ?? "");
    const tag =
      notice.kind === "taking_over"
        ? "taking-over"
        : notice.kind === "send_failed"
          ? "send-failed"
          : notice.kind;
    const fallbackTitle = (): string => {
      switch (notice.kind) {
        case "direct":
          return bare ? `已送达 @${bare}` : "已直发送至目标";
        case "unadopted":
          return `已拦截：@${bare} 尚未认领（只读）`;
        case "taking_over":
          return `已暂缓发送至 @${bare}`;
        case "unknown":
          return bare ? `未发送：找不到 @${bare}` : "未发送：未找到目标别名";
        case "ambiguous":
          return `未发送：@${bare} 存在多个匹配目标`;
        case "send_failed":
          return bare ? `未发送：@${bare} 投递未完成` : "未发送：投递未完成";
      }
    };
    const fallbackText = (): string => {
      switch (notice.kind) {
        case "direct":
          return "已写入协作记录，并在画布高亮目标。";
        case "unadopted":
          return "外部终端默认只读，禁止盲写。认领后可立即发送。";
        case "taking_over":
          return detailMode()
            ? "对方正在被接管，已暂缓发送（TAKING_OVER 保护，写入 0 次）。"
            : "对方正在被你亲自处理，消息已暂缓。";
        case "unknown":
          return "不会猜测目标，避免误发。请从候选列表选择明确的 @别名。";
        case "ambiguous":
          return "无法确定唯一目标，不会猜测发送对象。请补充完整别名或仓库名后重试。";
        case "send_failed":
          if (!detailMode() || notice.code === undefined || notice.code.trim() === "") {
            return "目标别名已匹配，但投递未完成，请稍后重试。";
          }
          return `目标别名已匹配，但投递未完成（${notice.code}），请稍后重试。`;
      }
    };
    const suggestions = (
      notice.suggestions ??
      (notice.kind === "unknown"
        ? (props.aliasCandidates ?? []).slice(0, 3).map((candidate) => bareAliasName(candidate.alias))
        : [])
    ).filter((item) => bareAliasName(item) !== "");
    const toneClass =
      notice.kind === "direct"
        ? "border-accent bg-bubble"
        : notice.kind === "unadopted" || notice.kind === "taking_over"
          ? "border-warn bg-surface"
          : "border-danger bg-surface";

    return (
      <View
        testID={`route-notice-${tag}`}
        accessibilityLiveRegion="polite"
        style={notice.kind === "direct" ? routePulseMotion.style : undefined}
        class={`gap-2 rounded-(--radius-md) border px-2.5 py-2 ${toneClass}`}
      >
        <View class="flex-row items-center justify-between gap-2">
          <Text testID="route-notice-title" class="min-w-0 flex-1 text-(length:--text-label) font-semibold text-ink">
            {notice.title ?? fallbackTitle()}
          </Text>
          {notice.kind === "direct" ? (
            <View
              testID="route-notice-pulse"
              accessibilityLabel="协作脉冲已触发"
              class="h-2 w-2 shrink-0 rounded-(--radius-full) bg-accent"
            />
          ) : null}
        </View>
        <Text testID="route-notice-text" class="text-(length:--text-label) text-ink-dim">
          {notice.text ?? fallbackText()}
        </Text>
        {notice.kind === "unadopted" && bare !== "" ? (
          <View class="flex-row flex-wrap items-center gap-2">
            <Button
              testID="route-adopt-and-send"
              onPress={() => props.onAdoptAndSend?.(bare)}
              class={`min-h-7 items-center justify-center rounded-(--radius-sm) bg-accent px-2.5 py-0.5 ${focusRing}`}
            >
              <Text class="text-(length:--text-label) font-semibold text-primary-ink">认领后发送</Text>
            </Button>
          </View>
        ) : null}
        {notice.kind === "taking_over" && bare !== "" ? (
          <View class="flex-row flex-wrap items-center gap-2">
            <Button
              testID="route-follow-up-alias"
              onPress={() => followUpAlias(bare)}
              class={`min-h-7 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-2.5 py-0.5 ${focusRing}`}
            >
              <Text class="text-(length:--text-label) text-accent">{`@${bare} 跟进`}</Text>
            </Button>
          </View>
        ) : null}
        {(notice.kind === "unknown" || notice.kind === "ambiguous") && suggestions.length > 0 ? (
          <View testID="route-notice-suggestions" class="flex-row flex-wrap items-center gap-1.5">
            {suggestions.map((item) => {
              const suggestionBare = bareAliasName(item);
              return (
                <Button
                  testID={`route-suggest-${suggestionBare}`}
                  onPress={() => fillComposer(`@${suggestionBare} `)}
                  class={`min-h-7 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-2 py-0.5 ${focusRing}`}
                >
                  <Text class="text-(length:--text-label) text-accent">{`@${suggestionBare}`}</Text>
                </Button>
              );
            })}
          </View>
        ) : null}
      </View>
    );
  };

  const renderMentionMenu = () => {
    if (!mentionOpen()) return null;
    const items = mentionItems();
    const activeIdx = activeMentionIndex();
    return (
      <Scroll
        testID="hub-mention-menu"
        role="listbox"
        accessibilityLabel="目标候选列表"
        class="max-h-64 rounded-(--radius-md) border border-edge-strong bg-surface"
        contentClass="gap-0.5 p-1"
      >
        <View class="flex-row items-center justify-between px-2 py-1">
          <Text class="text-(length:--text-label) text-ink-faint">选择目标</Text>
          <Text class="text-(length:--text-label) text-ink-faint">
            <DecorativeGlyph glyph="↑↓" />
            {" · Enter · Esc"}
          </Text>
        </View>
        {items.map((candidate, index) => {
          const bare = bareAliasName(candidate.alias);
          const badge = candidateBadge(candidate);
          const meta = [candidate.id, candidate.repoDisplayName, candidate.workspaceLabel || candidate.machineId]
            .filter((part): part is string => typeof part === "string" && part.trim() !== "")
            .join(" · ");
          const active = index === activeIdx;
          return (
            <View
              ref={(node: ViewRef) => {
                candidateRefs.set(bare, node);
              }}
              class="w-full"
            >
              <Button
                testID={`mention-candidate-${bare}`}
                accessibilityState={{ selected: active }}
                onPress={() => insertMention(candidate)}
                class={`w-full flex-col items-start gap-0.5 rounded-(--radius-sm) px-2 py-1.5 text-left hover:bg-surface-hover ${active ? "bg-surface-raised border border-accent" : "border border-surface"}`}
              >
              <View class="w-full flex-row items-center gap-2">
                <View
                  testID={`mention-dot-${bare}`}
                  class={`h-2 w-2 shrink-0 rounded-(--radius-full) ${candidateDotClass(candidate)}`}
                />
                <Text class="text-(length:--text-label) font-semibold text-accent">{`@${bare}`}</Text>
                <View class={`rounded-(--radius-full) border bg-surface px-1.5 py-0.5 ${badge.badgeClass}`}>
                  <Text class={`text-(length:--text-label) font-semibold ${badge.textClass}`}>
                    {badge.text}
                  </Text>
                </View>
              </View>
              <Text testID={`mention-duty-${bare}`} class="w-full text-(length:--text-label) text-ink-dim">
                {candidate.duty || "未填写职责"}
              </Text>
              {meta !== "" ? (
                <Text testID={`mention-meta-${bare}`} class="w-full text-(length:--text-label) text-ink-faint">
                  {meta}
                </Text>
              ) : null}
              </Button>
            </View>
          );
        })}
      </Scroll>
    );
  };

  const openL2Count = () =>
    props.l2Cards.filter((card) => card.resolvedOptionId === null).length;

  const timelineItems = (): readonly HubTimelineItem[] => {
    if (props.timeline !== undefined) {
      const ordered = orderedTimeline(props.timeline);
      return ordered.some((item) => item.kind !== "snapshot") ? ordered : [];
    }
    const items: HubTimelineItem[] = [
      ...props.userMessages
        .filter((message) => stripMstarIntentBlock(message.text).trim() !== "")
        .map((message): HubTimelineItem => ({ kind: "user", at: message.at, sortAtMs: message.sortAtMs, message })),
      ...props.l1Messages
        .filter((message) => stripMstarIntentBlock(message.text).trim() !== "")
        .map((message): HubTimelineItem => ({ kind: "l1", at: message.at, sortAtMs: message.sortAtMs, message })),
      ...props.l2Cards.map((card): HubTimelineItem => {
        const rawAt = (card as L2DecisionCardItem & { readonly at?: string }).at ?? card.resolvedAt ?? "";
        return { kind: "l2", at: rawAt, sortAtMs: card.sortAtMs, card };
      }),
    ];
    if (items.length === 0) return [];
    const ordered = orderedTimeline(items);
    const lastAt = ordered[ordered.length - 1].at;
    return [
      ...ordered,
      {
        kind: "snapshot",
        at: lastAt,
        sortAtMs: Number.POSITIVE_INFINITY,
        id: "auto-summary",
        lines: [
          `${openL2Count()} 件事等你拿主意`,
          `${props.l1Messages.length} 条进展简报 · ${props.userMessages.length} 条对话消息`,
        ],
      },
    ];
  };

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

  const confirmL2 = (cardId: string) => {
    props.onConfirmL2(cardId);
    restoreComposerFocus();
  };

  const renderUserMessage = (message: HubAssistantUserItem) => {
    const fromAssistant = message.sender === "assistant";
    const text = stripMstarIntentBlock(message.text).trim();
    return (
      <View
        testID={`hub-message-${message.id}`}
        class={`gap-1.5 rounded-(--radius-md) border p-3 ${
          fromAssistant
            ? "border-edge bg-surface-raised"
            : "border-accent bg-bubble"
        }`}
      >
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-(length:--text-label) font-semibold text-ink">
            {fromAssistant ? props.assistantName : "你"}
          </Text>
          <Text class="shrink-0 text-(length:--text-label) text-ink-faint">
            {message.at}
          </Text>
        </View>
        <Text class="text-(length:--text-copy) text-ink">{text}</Text>
        {message.badge && detailMode() ? (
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
              {"在看板中查看 "}
              <DecorativeGlyph glyph="→" />
            </Text>
          </Button>
        ) : null}
      </View>
    );
  };

  const renderL1Message = (message: HubAssistantL1Item) => {
    const text = stripMstarIntentBlock(message.text).trim();
    return (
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
        {text !== "" ? <Text class="text-(length:--text-copy) text-ink-dim">{text}</Text> : null}
        {message.surfacePinned || message.surfaceProjected ? (
          <View
            testID={`l1-surface-bar-${message.id}`}
            class="flex-row flex-wrap items-center justify-between gap-2 rounded-(--radius-sm) bg-surface px-2 py-1"
          >
            <View class="rounded-(--radius-full) border border-accent bg-bubble px-2 py-0.5">
              <Text class="text-(length:--text-label) font-semibold text-accent">
                {detailMode() ? (message.surfacePinned ? "已钉住" : "已投影至画布") : (message.surfacePinned ? "已置顶" : "已同步到看板")}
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
          <View class="flex-row items-center justify-between gap-2 rounded-(--radius-sm) bg-surface px-2.5 py-1.5">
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
    );
  };

  const renderSnapshot = (
    item: Extract<HubTimelineItem, { readonly kind: "snapshot" }>,
  ) => (
    <View
      testID={`hub-snapshot-${item.id}`}
      class="gap-1.5 rounded-(--radius-md) border border-edge bg-surface-raised p-3"
    >
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-(length:--text-label) font-semibold text-accent">
          {detailMode() ? "OpenUI 动态摘要卡" : (item.title ?? "此刻全局速览")}
        </Text>
        <Text class="text-(length:--text-label) text-ink-faint">{item.at}</Text>
      </View>
      {item.text !== undefined && stripMstarIntentBlock(item.text).trim() !== "" ? (
        <Text class="text-(length:--text-copy) text-ink">
          {stripMstarIntentBlock(item.text).trim()}
        </Text>
      ) : null}
      {(item.lines ?? []).map((line) => (
        <Text class="text-(length:--text-label) text-ink-dim">{line}</Text>
      ))}
    </View>
  );

  return (
    <View
      testID="hub-assistant-panel"
      accessibilityLabel="总助理常驻流"
      class="h-full min-h-0 flex-1 flex-col border-l border-edge bg-surface"
    >
      <View class="border-b border-edge bg-surface-raised">
        {renaming() ? (
          <View class="gap-1 px-3 py-2">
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
          <View class="min-h-11 flex-row flex-wrap items-center gap-2 px-3 py-1">
            <View class="min-w-0 flex-row items-center gap-1.5">
              <Text
                testID="assistant-header-name"
                class="text-(length:--text-heading) font-semibold text-ink"
              >
                {props.assistantName}
              </Text>
              <View
                testID="assistant-connection-dot"
                accessibilityLabel={connectionDot().label}
                class={`h-1.5 w-1.5 rounded-(--radius-full) ${connectionDot().class}`}
              />
              <Button
                testID="assistant-rename-trigger"
                accessibilityLabel="自定义总助理与桌宠名字"
                onPress={openRename}
                class={`min-h-6 items-center justify-center rounded-(--radius-sm) border border-edge bg-surface px-2 py-0.5 hover:bg-surface-hover ${focusRing}`}
              >
                <Text class="text-(length:--text-label) text-ink-dim">改名</Text>
              </Button>
            </View>
            {openL2Count() > 0 ? (
              <View class="rounded-(--radius-full) border border-warn bg-surface px-2 py-0.5">
                <Text testID="l2-pending-count" class="text-(length:--text-label) font-semibold text-warn">
                  {`${openL2Count()} 项待拍板`}
                </Text>
              </View>
            ) : null}
            <View class="min-w-0 flex-1" />
            {props.gateEvents.length > 0 ? (
              <Button
                testID="zero-llm-gate-pill"
                accessibilityLabel="查看后台值守过滤记录"
                expanded={gateExpanded()}
                onPress={() => gateExpanded.set(!gateExpanded())}
                class={`min-h-6 flex-row items-center gap-1 rounded-(--radius-full) border px-2 py-0.5 hover:bg-surface-hover ${focusRing} ${
                  detailMode() ? "border-edge bg-surface" : "border-edge bg-bubble"
                }`}
              >
                <Text class="text-(length:--text-label) text-ink-dim">
                  {detailMode()
                    ? `零模型门禁 · 0 Token · 0.6E 上下文交接 · 已过滤 ${props.gateEvents.length} 条`
                    : `已过滤 ${props.gateEvents.length} 条播报`}
                </Text>
                <DecorativeGlyph
                  glyph={gateExpanded() ? "▴" : "▾"}
                  class="text-(length:--text-label) text-ink-faint"
                />
              </Button>
            ) : null}
            <Button
              testID="assistant-context-pill"
              accessibilityLabel={detailMode() ? "查看 4 段上下文与异步交接头" : "查看上下文交接摘要"}
              onPress={props.onOpenContextModal}
              class={`min-h-6 items-center justify-center rounded-(--radius-full) border border-edge bg-surface px-2 py-0.5 hover:bg-surface-hover ${focusRing}`}
            >
              <Text class="text-(length:--text-label) text-ink-dim">
                {detailMode() ? "上下文 · 0.6E 异步交接头" : "查看上下文交接摘要"}
              </Text>
            </Button>
          </View>
        )}

        {detailMode() ? (
          <View class="flex-row flex-wrap items-center gap-1.5 px-3 pb-1.5">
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
          </View>
        ) : null}

        {gateExpanded() && props.gateEvents.length > 0 ? (
          <View
            testID="zero-llm-gate-log"
            class="mx-3 mb-2 gap-1 rounded-(--radius-sm) bg-surface p-2.5"
          >
            {props.gateEvents.map((event) => (
              <View class="flex-row items-start gap-2">
                <Text class="shrink-0 text-(length:--text-label) text-ink-faint">
                  {event.at}
                </Text>
                <Text class="min-w-0 flex-1 text-(length:--text-label) text-ink-dim">
                  {detailMode() ? stripMstarIntentBlock(event.text) : "已自动收起一条琐碎状态播报"}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
      </View>

      {props.hint !== undefined ? (
        <View
          testID="hub-light-hints"
          class="min-h-6 flex-row items-center gap-2 border-b border-edge bg-surface px-3"
        >
          <Text
            testID="hub-light-hint-text"
            class="min-w-0 flex-1 text-(length:--text-label) text-ink-faint"
          >
            <DecorativeGlyph glyph={props.hint.icon} />
            {` ${stripMstarIntentBlock(props.hint.text)}`}
          </Text>
        </View>
      ) : null}

      <Scroll testID="hub-assistant-stream" class="flex-1" contentClass="gap-3 p-3">
        {timelineItems().length === 0 ? (
          <View testID="hub-welcome-guide" class="gap-1.5 rounded-(--radius-md) bg-surface-raised p-3">
            <View class="flex-row items-center gap-2">
              <DecorativeGlyph glyph="✦" class="text-(length:--text-title) text-accent" />
              <Text class="text-(length:--text-heading) font-semibold text-ink">你好，我是{props.assistantName}</Text>
            </View>
            <Text class="text-(length:--text-copy) text-ink-dim">
              告诉我你想做什么。我会帮你梳理第一步，有事需要你拍板时再提醒你。
            </Text>
          </View>
        ) : null}
        {timelineItems().map((item) => {
          switch (item.kind) {
            case "user":
              return renderUserMessage(item.message);
            case "l1":
              return renderL1Message(item.message);
            case "l2":
              return (
                <L2DecisionCard
                  card={item.card}
                  cardRef={(node) => {
                    l2CardRefs.set(item.card.id, node);
                  }}
                  detailMode={detailMode()}
                  highlighted={props.highlightedL2Id === item.card.id}
                  onSelectOption={props.onSelectL2Option}
                  onConfirm={confirmL2}
                  onRetryL2={props.onRetryL2}
                  onJumpNode={props.onJumpNode}
                />
              );
            case "snapshot":
              return renderSnapshot(item);
          }
        })}
      </Scroll>

      <View class="relative gap-2 border-t border-edge bg-surface-raised px-3 py-2.5">
        {renderRouteNotice()}
        {renderDispatchReceipt()}
        {renderMentionMenu()}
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

        <View
          class={`gap-2 rounded-(--radius-md) border bg-surface p-2 focus-within:ring-2 focus-within:ring-focus ${
            composerFocused() ? "border-accent" : "border-edge-strong"
          }`}
        >
          <Input
            ref={(node: InputRef) => {
              composerInput = node;
            }}
            testID="hub-composer-input"
            accessibilityLabel={`给${props.assistantName}发消息`}
            multiline
            submitBehavior="submit"
            value={props.draft}
            readonly={Boolean(props.sending)}
            placeholder={`对${props.assistantName}说说你的想法或偏好……`}
            class="min-h-[44px] w-full px-1 py-1 text-(length:--text-copy) text-ink"
            onChange={(event) => {
              cursorPos.set(event.value.length);
              mentionIndex.set(0);
              dismissedToken.set(null);
              props.onChangeDraft(event.value);
            }}
            onSelectionChange={(event) => cursorPos.set(event.start)}
            onFocus={() => {
              composerFocused.set(true);
              if (cursorPos() === null) cursorPos.set(props.draft.length);
            }}
            onBlur={() => composerFocused.set(false)}
            onCompositionChange={(event) => composing.set(event.composing)}
            onSubmit={send}
          />
          <View class="flex-row items-center justify-between gap-2">
            <Text
              testID="hub-composer-status"
              class="min-w-0 flex-1 text-(length:--text-label) text-ink-faint"
            >
              {props.composerStatus ?? (detailMode() ? "通过 Foreman 会话发送" : "")}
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
                  {props.sending ? "发送中……" : "发送"}
                </Text>
              </Button>
            </View>
          </View>
        </View>
      </View>
    </View>
  );
}
