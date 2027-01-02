import { Clipboard, Scroll, Text, View, effect, keymap, linkedSignal, signal } from "nsh";
import { Button, Input } from "nsh/base";
import type {
  MindcoreAdoptPreview,
  MindcoreCandidateItem,
  MindcoreNodeSnapshot,
} from "../console-state-ports";
import type {
  CanvasNodeItem,
  CanvasNodeStatus,
  L2DecisionCardItem,
} from "../console-state-v3";
import type { FactoryExecResult } from "../factory-exec";
import type { SingleProcessHub } from "../single-process-hub";
import { L2DecisionCard } from "./L2DecisionCard";
import { MemoryPanel, type MemoryPanelProps } from "./MemoryPanel";
import { DecorativeGlyph } from "./ui-primitives";
import {
  DEFAULT_ASSISTANT_NAME,
  bossRoleLabel,
  bossStatusLabel,
  exchangeCategoryLabel,
  stripMstarIntentBlock,
} from "../console-state-copy";
import { subCanvasRootActorId } from "./SceneRenderer";
import { formatSceneElapsed, routableMentionAlias } from "../console-state-scene";
import {
  COPIED_LABEL,
  COPY_FAILED_LABEL,
  COPY_UNCONFIRMED_LABEL,
  copyGuideCommand,
} from "../guide-copy";
import type {
  SceneActorIR,
  SceneExchangePairIR,
  SceneExchangeProtocol,
  SceneExchangeRecordIR,
  SceneHarnessSummaryIR,
  SceneMemoryIR,
  SceneRefusalNoticeIR,
} from "./scene-ir-contract";

export type ExternalTerminalTailStatus = "loading" | "ready" | "empty" | "unavailable" | "error";

export interface ExternalTerminalTailView {
  readonly address: string;
  readonly status: ExternalTerminalTailStatus;
  readonly text: string;
}

export type NodeInspectorDrawerTab = "brief" | "collab" | "mind";

export type ExchangeCategoryFilter = "全部" | "同步" | "核验" | "任务" | "结论";

interface UpsertActorIdentityInput {
  readonly actorId?: string;
  readonly address?: string;
  readonly alias?: string;
  readonly duty?: string;
  readonly machineId?: string;
  readonly factoryId?: string;
}

interface AdoptExternalActorInput {
  readonly address: string;
  readonly alias?: string;
  readonly duty?: string;
  readonly factoryId?: string;
}

interface ListActorExchangesFilterInput {
  readonly actorId?: string;
  readonly alias?: string;
  readonly limit?: number;
}

interface HubDrawerExtensions {
  steerActor?: (
    actorId: string,
    prompt: string,
  ) => Promise<FactoryExecResult<{ readonly sent: boolean }>>;
  getLatestRefusal?: () => SceneRefusalNoticeIR | null;
  clearLatestRefusal?: () => void;
  listActorExchanges?: (
    filter?: ListActorExchangesFilterInput,
  ) => Promise<readonly SceneExchangeRecordIR[]>;
  upsertActorIdentity?: (
    input: UpsertActorIdentityInput,
  ) => Promise<FactoryExecResult<unknown>>;
  adoptExternalActor?: (
    input: AdoptExternalActorInput,
  ) => Promise<FactoryExecResult<unknown>>;
  getHcLabelSyncEnabled?: () => boolean;
  setHcLabelSyncEnabled?: (enabled: boolean) => Promise<boolean>;
}

const EXCHANGE_FILTERS: readonly ExchangeCategoryFilter[] = [
  "全部",
  "同步",
  "核验",
  "任务",
  "结论",
];

const EXCHANGE_FILTER_SLUG: Readonly<Record<ExchangeCategoryFilter, string>> = {
  全部: "all",
  同步: "sync",
  核验: "verify",
  任务: "task",
  结论: "conclusion",
};

const PROTOCOL_LABEL: Readonly<Record<SceneExchangeProtocol, string>> = {
  hc_envelope: "hc 抓包",
  chief_route: "派活",
  steer: "补充指示",
  outbox: "经手入库",
  hc_doc: "hc 文档",
};

function bareAlias(value: string): string {
  return value.trim().replace(/^@+/, "");
}

function safeDomId(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]+/g, "-");
}

function tokenVariants(value: string): string[] {
  const clean = bareAlias(value);
  if (clean === "") return [];
  const segments = clean.replace(/^hc:\/\//, "").split("/").filter(Boolean);
  const last = segments[segments.length - 1];
  return last !== undefined && last !== clean ? [clean, last] : [clean];
}

function exchangeEnvelopeBody(record: SceneExchangeRecordIR): string {
  if (record.body.includes("<hc from=")) return record.body;
  const from = bareAlias(record.fromAlias) || record.fromActorId;
  return `<hc from="${from}">${record.body}</hc>`;
}

function formatExchangeTime(occurredAtMs: number): string {
  const date = new Date(occurredAtMs);
  if (Number.isNaN(date.getTime())) return "—";
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

interface NodeInspectorDrawerProps {
  readonly open: boolean;
  readonly mode: "brief" | "mind";
  readonly activeTab?: NodeInspectorDrawerTab;
  readonly initialTab?: NodeInspectorDrawerTab;
  readonly pair?: SceneExchangePairIR | null;
  readonly exchanges?: readonly SceneExchangeRecordIR[];
  readonly actors?: readonly SceneActorIR[];
  readonly contextActorId?: string | null;
  readonly hcLabelSyncEnabled?: boolean;
  readonly onChangeHcLabelSync?: (enabled: boolean) => void;
  readonly onChangeTab?: (tab: NodeInspectorDrawerTab) => void;
  readonly onMentionActor?: (alias: string) => void;
  readonly onAdoptExternalActor?: (input: {
    readonly actorId: string;
    readonly address: string;
    readonly alias?: string;
    readonly duty?: string;
    readonly factoryId?: string;
  }) => void | Promise<void>;
  readonly onUpdateActorIdentity?: (input: {
    readonly actorId: string;
    readonly alias: string;
    readonly duty: string;
    readonly factoryId?: string;
  }) => void | Promise<void>;
  readonly onOpenActorSubCanvas?: (actorId: string) => void;
  readonly onOpenSettings?: () => void;
  readonly node: CanvasNodeItem | null;
  readonly mind: MindcoreNodeSnapshot | null;
  readonly l2Card: L2DecisionCardItem | null;
  readonly actionNotice?: string | null;
  readonly memoryPanelProps?: MemoryPanelProps;
  readonly escapeDisabled?: boolean;
  readonly onChangeMode: (mode: "brief" | "mind") => void;
  readonly onClose: () => void;
  readonly onOpenMStarView: (node: CanvasNodeItem) => void;
  readonly onTakeoverHerdr: (node: CanvasNodeItem) => void;
  readonly onSelectL2Option: (cardId: string, optionId: string) => void;
  readonly onConfirmL2: (cardId: string) => void;
  readonly onReviewCandidate: (
    factoryId: string,
    candidateId: string,
    action: "promote" | "drop",
  ) => void;
  readonly onAbsorbAll: (factoryId: string) => void;
  readonly assistantName?: string;
  readonly detailMode?: boolean;
  readonly takingOver?: boolean;
  readonly onHandBack?: (node: CanvasNodeItem) => void;
  readonly onConfirmFocus?: () => void;
  readonly adoptPreview?: MindcoreAdoptPreview | null;
  readonly adoptSourceFactoryIds?: readonly string[];
  readonly hub?: SingleProcessHub | null;
  readonly actor?: SceneActorIR | null;
  readonly factories?: readonly { readonly id: string; readonly name: string }[];
  readonly sceneMemory?: SceneMemoryIR | null;
  readonly harnessSummary?: SceneHarnessSummaryIR | null;
  readonly externalTerminalTail?: ExternalTerminalTailView | null;
  readonly onRefreshExternalTerminalTail?: () => void;
  readonly onOpenPrLink?: (prRef: string, previewUrl?: string) => void;
  readonly refusalNotice?: SceneRefusalNoticeIR | null;
  readonly onRetryRefusal?: () => boolean | Promise<boolean>;
  readonly refusalRetryAvailable?: boolean;
  readonly onAdoptPreview?: (sourceFactoryId: string) => void;
  readonly onAdopt?: (
    item: { readonly recordId?: string; readonly entryId?: string },
  ) => void;
}

const focusRing = "focus-visible:ring-2 focus-visible:ring-focus";

const REFUSAL_LAYER1_COPY: Readonly<Record<string, string>> = {
  RATE_LIMITED: "服务繁忙，进度已保留。",
  QUOTA_EXCEEDED: "额度已用完，进度已保留。",
  MODEL_NOT_FOUND: "当前模型不可用，请切换模型后重试。",
  CONTEXT_OVERFLOW: "上下文已满，请精简后继续。",
};

export function refusalLayer1Copy(code: string): string {
  return REFUSAL_LAYER1_COPY[code] ?? "本次请求未完成，进度已保留。";
}

export function drawerFactoryChoices(
  factories: readonly { readonly id: string; readonly name: string }[] | undefined,
  currentFactoryId: string | null,
): readonly { readonly id: string | null; readonly label: string }[] {
  const choices: { readonly id: string | null; readonly label: string }[] = [
    { id: null, label: "不归属 / 未认领只读" },
  ];
  const seen = new Set<string>();
  for (const factory of factories ?? []) {
    if (seen.has(factory.id)) continue;
    seen.add(factory.id);
    choices.push({ id: factory.id, label: `${factory.name} (${factory.id})` });
  }
  if (currentFactoryId !== null && currentFactoryId !== "" && !seen.has(currentFactoryId)) {
    choices.push({ id: currentFactoryId, label: currentFactoryId });
  }
  return choices;
}

export function buildIdentityUpsertInput(input: {
  readonly actorId: string;
  readonly address?: string;
  readonly alias: string;
  readonly duty: string;
  readonly factoryId: string | null;
}): UpsertActorIdentityInput {
  return {
    actorId: input.actorId,
    ...(input.address !== undefined ? { address: input.address } : {}),
    alias: input.alias,
    duty: input.duty,
    factoryId: input.factoryId !== null && input.factoryId.trim() !== "" ? input.factoryId : "",
  };
}

export function buildAdoptExternalInput(input: {
  readonly address: string;
  readonly alias?: string;
  readonly duty?: string;
  readonly factoryId: string | null;
}): AdoptExternalActorInput {
  return {
    address: input.address,
    ...(input.alias !== undefined && input.alias !== "" ? { alias: input.alias } : {}),
    ...(input.duty !== undefined && input.duty !== "" ? { duty: input.duty } : {}),
    factoryId: input.factoryId !== null && input.factoryId.trim() !== "" ? input.factoryId : "",
  };
}

export function factoryMcpStatusText(memory: SceneMemoryIR | null | undefined): string {
  if (memory?.mcpBinaryAvailable === true) return "mstar-factory-mind MCP：可用（stdio）";
  if (memory?.mcpBinaryAvailable === false) return "mstar-factory-mind MCP：未就绪";
  return "mstar-factory-mind MCP：状态未提供";
}

export function formatHarnessSummaryText(
  summary: SceneHarnessSummaryIR | null | undefined,
): string | null {
  if (summary === null || summary === undefined) return null;
  return `活跃工作流 ${summary.activeWorkflows} · 待审交付 ${summary.pendingBundleCount} · 待拍板 ${summary.pendingDecisionCount}`;
}

export function terminalTailDisplayText(
  tail: ExternalTerminalTailView | null | undefined,
  fallbackSnippet?: string,
): string {
  if (tail != null) {
    switch (tail.status) {
      case "loading":
        return "正在读取终端尾行……";
      case "ready":
        return tail.text.trim() !== "" ? tail.text : "终端暂无输出。";
      case "empty":
        return "终端暂无输出。";
      case "unavailable":
        return "当前环境未提供终端尾行读取能力。";
      case "error":
        return "终端尾行读取失败，请稍后重试。";
    }
  }
  if (fallbackSnippet !== undefined && fallbackSnippet.trim() !== "") return fallbackSnippet;
  return "暂未获取到终端尾行。";
}

export function drawerPrLinkLabel(actor: SceneActorIR | null | undefined): string | null {
  const prRef = actor?.prRef?.trim() ?? "";
  const previewUrl = actor?.previewUrl?.trim() ?? "";
  if (prRef === "") return previewUrl !== "" ? "打开在线预览" : null;
  if (prRef.startsWith("http://") || prRef.startsWith("https://")) return "打开 PR 链接";
  return prRef.startsWith("#") ? `PR ${prRef}` : prRef;
}

const STATUS_SYMBOL: Readonly<Record<CanvasNodeStatus, string>> = {
  running: "●",
  attention: "▲",
  blocked: "■",
  done: "✓",
};

const STATUS_PILL_WRAP: Readonly<Record<CanvasNodeStatus, string>> = {
  running: "border-accent bg-bubble",
  attention: "border-warn bg-surface",
  blocked: "border-danger bg-surface",
  done: "border-positive bg-surface",
};

const STATUS_PILL_TEXT: Readonly<Record<CanvasNodeStatus, string>> = {
  running: "text-accent",
  attention: "text-warn",
  blocked: "text-danger",
  done: "text-positive",
};

const PERMISSION_ROWS: readonly {
  readonly name: string;
  readonly grant: string;
  readonly glyph?: string;
  readonly isHubOnly: boolean;
}[] = [
  { name: "recall", grant: "并发读", glyph: "✓", isHubOnly: false },
  { name: "knowledge_read", grant: "并发读", glyph: "✓", isHubOnly: false },
  { name: "capture", grant: "候选写", glyph: "✓", isHubOnly: false },
  { name: "knowledge_write", grant: "仅 Hub 串行", isHubOnly: true },
];

function KvRow(props: { readonly label: string; readonly value: string }) {
  return (
    <View class="flex-row items-start gap-2">
      <Text style={{ numberOfLines: 1 }} class="shrink-0 text-(length:--text-label) text-ink-faint">
        {props.label}
      </Text>
      <Text class="min-w-0 flex-1 text-(length:--text-label) text-ink">
        {props.value}
      </Text>
    </View>
  );
}

function candidateBadgeLabel(status: MindcoreCandidateItem["status"], detailMode: boolean): string {
  if (detailMode) {
    if (status === "pending") return "待归并";
    if (status === "promoted") return "已 promote";
    return "已 drop";
  }
  if (status === "pending") return "等你点头";
  if (status === "promoted") return "已记住";
  return "暂不记录";
}

function candidateBadgeClasses(status: MindcoreCandidateItem["status"]): {
  readonly wrap: string;
  readonly text: string;
} {
  if (status === "pending") {
    return { wrap: "border-warn bg-surface", text: "text-warn" };
  }
  if (status === "promoted") {
    return { wrap: "border-positive bg-surface", text: "text-positive" };
  }
  return { wrap: "border-edge bg-surface", text: "text-ink-faint" };
}

/**
 * Minimal 5-element Node Brief Drawer paired with the Mindcore candidate review
 * drawer. Reuses `L2DecisionCard` with zero preselection and syncs directly with
 * the Hub Assistant decision stream.
 */
export function NodeInspectorDrawer(props: NodeInspectorDrawerProps) {
  const expandedNodeId = signal<string | null>(null);
  const closedInDetailNodeId = signal<string | null>(null);
  const detailMode = () => props.detailMode === true;
  const assistantName = () =>
    props.assistantName ?? props.memoryPanelProps?.assistantName ?? DEFAULT_ASSISTANT_NAME;
  const protocolLabel = (protocol: SceneExchangeProtocol): string =>
    protocol === "chief_route" ? `${assistantName()}派活` : (PROTOCOL_LABEL[protocol] ?? protocol);
  const isTechExpanded = (nodeId: string) =>
    closedInDetailNodeId() !== nodeId && (detailMode() || expandedNodeId() === nodeId);
  const isTakingOverNode = (node: CanvasNodeItem) =>
    props.takingOver === true ||
    props.actor?.takingOver === true ||
    props.actor?.state === "taking_over" ||
    (node as CanvasNodeItem & { readonly takingOver?: boolean }).takingOver === true;
  const nodeRoleText = (node: CanvasNodeItem) => {
    const label = bossRoleLabel(node.roleLabel, detailMode());
    if (!detailMode() && node.kind === "orche" && (node.roleLabel === "调度" || node.roleLabel === "orche")) {
      return bossRoleLabel("orche", false);
    }
    return label;
  };
  const toggleTech = (nodeId: string) => {
    if (isTechExpanded(nodeId)) {
      expandedNodeId.set(null);
      closedInDetailNodeId.set(nodeId);
    } else {
      closedInDetailNodeId.set(null);
      expandedNodeId.set(nodeId);
    }
  };

  const expandedToolIds = signal<Readonly<Record<string, boolean>>>({});
  const steerDraft = signal("");
  const steerSending = signal(false);
  const steerNotice = signal<string | null>(null);
  const copyState = signal<{ readonly token: string; readonly label: string } | null>(null);
  const dismissedRefusal = signal<SceneRefusalNoticeIR | null>(null);
  const refusalRetrying = signal(false);
  const refusalRetryError = signal<string | null>(null);
  const identityAliasDraft = linkedSignal(() => bareAlias(props.actor?.alias ?? ""));
  const identityDutyDraft = linkedSignal(() => props.actor?.duty ?? "");
  const identityFactoryDraft = linkedSignal<string | null>(() => props.actor?.factoryId ?? null);
  const identitySaving = signal(false);
  const adoptingExternal = signal(false);
  const identityError = signal<string | null>(null);
  const identityNotice = signal<string | null>(null);
  const localHcSync = signal<boolean | null>(null);
  const catFilter = linkedSignal<ExchangeCategoryFilter>(() => {
    void props.open;
    void props.pair?.pairKey;
    return "全部";
  });
  const localTab = linkedSignal<NodeInspectorDrawerTab>(() => {
    void props.open;
    return props.activeTab ?? props.initialTab ?? (props.mode === "mind" ? "mind" : "brief");
  });
  const expandedExchangeIds = signal<Readonly<Record<string, boolean>>>({});
  const hubExchanges = linkedSignal<readonly SceneExchangeRecordIR[] | null>(() => {
    void props.open;
    void props.pair?.actorAId;
    void props.contextActorId;
    void props.node?.id;
    void localTab();
    return null;
  });

  const clockNowMs = signal(Date.now());
  effect(() => {
    if (!props.open || isMemoryMode()) return;
    const timer = setInterval(() => clockNowMs.set(Date.now()), 1000);
    return () => clearInterval(timer);
  });
  const nodeElapsed = (node: CanvasNodeItem): string => {
    if (node.createdMs == null) return node.elapsed;
    clockNowMs();
    return formatSceneElapsed(node.createdMs, Date.now());
  };

  const isMemoryMode = () => props.memoryPanelProps !== undefined;

  const activeTab = (): NodeInspectorDrawerTab =>
    isMemoryMode() || props.node === null ? "mind" : localTab();

  const isVisible = () =>
    props.open && (isMemoryMode() || props.node !== null || props.mind !== null);

  const showMind = () =>
    !isMemoryMode() && props.mind !== null && (activeTab() === "mind" || props.node === null);

  const showCollab = () => !isMemoryMode() && props.node !== null && activeTab() === "collab";

  const selectTab = (tab: NodeInspectorDrawerTab) => {
    localTab.set(tab);
    if (tab === "brief" || tab === "mind") props.onChangeMode(tab);
    props.onChangeTab?.(tab);
  };

  effect(() => {
    if (!props.open || !showCollab()) return;
    const hub = (props.hub ?? null) as (SingleProcessHub & HubDrawerExtensions) | null;
    const listExchanges = hub?.listActorExchanges;
    if (typeof listExchanges !== "function") return;
    const pair = props.pair;
    const actorId =
      pair != null
        ? pair.actorAId
        : (props.contextActorId ?? props.actor?.id ?? props.node?.id);
    const filter: ListActorExchangesFilterInput = {
      limit: 500,
      ...(actorId !== undefined ? { actorId } : {}),
    };
    let cancelled = false;
    Promise.resolve()
      .then(() => listExchanges.call(hub, filter))
      .then((rows) => {
        if (!cancelled) hubExchanges.set(rows);
      })
      .catch(() => {
        if (!cancelled) hubExchanges.set([]);
      });
    return () => {
      cancelled = true;
    };
  });

  const actorTokensOf = (actorId: string): Set<string> => {
    const tokens = new Set(tokenVariants(actorId));
    for (const candidate of [...(props.actors ?? []), ...(props.actor ? [props.actor] : [])]) {
      if (candidate.id === actorId || candidate.address === actorId) {
        for (const value of [candidate.id, candidate.address, candidate.alias]) {
          if (value) for (const variant of tokenVariants(value)) tokens.add(variant);
        }
      }
    }
    return tokens;
  };

  const currentTokens = (): ReadonlySet<string> => {
    const tokens = new Set<string>();
    for (const value of [
      props.actor?.id,
      props.actor?.address,
      props.actor?.alias,
      props.node?.id,
      props.node?.addr,
    ]) {
      if (value) for (const variant of tokenVariants(value)) tokens.add(variant);
    }
    return tokens;
  };

  const recordMatchesTokens = (
    record: SceneExchangeRecordIR,
    tokens: ReadonlySet<string>,
    side: "from" | "to",
  ): boolean => {
    const id = side === "from" ? record.fromActorId : record.toActorId;
    const alias = side === "from" ? record.fromAlias : record.toAlias;
    return (
      tokenVariants(id).some((token) => tokens.has(token)) ||
      tokenVariants(alias).some((token) => tokens.has(token))
    );
  };

  const contextTokens = (): ReadonlySet<string> => {
    const contextId = props.contextActorId;
    return contextId !== undefined && contextId !== null && contextId !== ""
      ? actorTokensOf(contextId)
      : currentTokens();
  };

  const scopedExchanges = (): readonly SceneExchangeRecordIR[] => {
    const fetched = hubExchanges();
    const preview = props.exchanges ?? [];
    let source: readonly SceneExchangeRecordIR[];
    if (fetched === null) {
      source = preview;
    } else if (preview.length === 0) {
      source = fetched;
    } else {
      const byId = new Map<string, SceneExchangeRecordIR>();
      for (const row of fetched) byId.set(row.id, row);
      for (const row of preview) if (!byId.has(row.id)) byId.set(row.id, row);
      source = [...byId.values()];
    }
    const pair = props.pair;
    let scoped: readonly SceneExchangeRecordIR[];
    if (pair != null) {
      const aTokens = actorTokensOf(pair.actorAId);
      const bTokens = actorTokensOf(pair.actorBId);
      scoped = source.filter(
        (record) =>
          (recordMatchesTokens(record, aTokens, "from") && recordMatchesTokens(record, bTokens, "to")) ||
          (recordMatchesTokens(record, bTokens, "from") && recordMatchesTokens(record, aTokens, "to")),
      );
    } else {
      const tokens = currentTokens();
      scoped =
        tokens.size === 0
          ? source
          : source.filter(
              (record) =>
                recordMatchesTokens(record, tokens, "from") || recordMatchesTokens(record, tokens, "to"),
            );
    }
    return scoped
      .slice()
      .sort((a, b) => b.occurredAtMs - a.occurredAtMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  };

  const pairAliases = (): { readonly a: string; readonly b: string } => {
    const pair = props.pair;
    if (pair === null || pair === undefined) return { a: "", b: "" };
    const resolveAlias = (actorId: string): string => {
      const tokens = actorTokensOf(actorId);
      for (const record of scopedExchanges()) {
        if (recordMatchesTokens(record, tokens, "from") && bareAlias(record.fromAlias) !== "") {
          return bareAlias(record.fromAlias);
        }
        if (recordMatchesTokens(record, tokens, "to") && bareAlias(record.toAlias) !== "") {
          return bareAlias(record.toAlias);
        }
      }
      for (const candidate of [...(props.actors ?? []), ...(props.actor ? [props.actor] : [])]) {
        const matches =
          candidate.id === actorId ||
          candidate.address === actorId ||
          tokenVariants(candidate.id).some((token) => tokens.has(token)) ||
          tokenVariants(candidate.address).some((token) => tokens.has(token));
        if (!matches) continue;
        const alias = bareAlias(candidate.alias ?? "");
        if (alias !== "") return alias;
      }
      return bareAlias(actorId);
    };
    return { a: resolveAlias(pair.actorAId), b: resolveAlias(pair.actorBId) };
  };

  const pairHeaderRoute = (): { readonly from: string; readonly sym: string; readonly to: string } => {
    const pair = props.pair;
    if (pair === null || pair === undefined) return { from: "", sym: "→", to: "" };
    const { a, b } = pairAliases();
    const list = scopedExchanges();
    const aTokens = actorTokensOf(pair.actorAId);
    const ab = list.some((record) => recordMatchesTokens(record, aTokens, "from"));
    const ba = list.some((record) => recordMatchesTokens(record, aTokens, "to"));
    if (ab && !ba) return { from: `@${a}`, sym: "→", to: `@${b}` };
    if (ba && !ab) return { from: `@${b}`, sym: "→", to: `@${a}` };
    if (ab && ba) return { from: `@${a}`, sym: "⇄", to: `@${b}` };
    if (pair.bidirectional) return { from: `@${a}`, sym: "⇄", to: `@${b}` };
    return pair.latestDirection === "b_to_a"
      ? { from: `@${b}`, sym: "→", to: `@${a}` }
      : { from: `@${a}`, sym: "→", to: `@${b}` };
  };

  const followTarget = (): { readonly alias: string; readonly actorId?: string } | null => {
    const list = scopedExchanges();
    const current = currentTokens();
    const ownerTokens = contextTokens();
    const latest = list[0];
    if (props.pair != null) {
      const { a, b } = pairAliases();
      const aIsCurrent = tokenVariants(props.pair.actorAId).some((token) => ownerTokens.has(token));
      const bIsCurrent = tokenVariants(props.pair.actorBId).some((token) => ownerTokens.has(token));
      if (bIsCurrent && !aIsCurrent) {
        return { alias: a, actorId: props.pair.actorAId };
      }
      if (aIsCurrent && !bIsCurrent) {
        return { alias: b, actorId: props.pair.actorBId };
      }
      return { alias: a, actorId: props.pair.actorAId };
    }
    if (latest === undefined) return null;
    if (recordMatchesTokens(latest, current, "from") && !recordMatchesTokens(latest, current, "to")) {
      return { alias: bareAlias(latest.toAlias) || latest.toActorId, actorId: latest.toActorId };
    }
    if (recordMatchesTokens(latest, current, "to") && !recordMatchesTokens(latest, current, "from")) {
      return { alias: bareAlias(latest.fromAlias) || latest.fromActorId, actorId: latest.fromActorId };
    }
    return { alias: bareAlias(latest.fromAlias) || latest.fromActorId, actorId: latest.fromActorId };
  };

  const mentionAlias = () => routableMentionAlias(props.actor?.alias);

  const hcLabelEnabled = (): boolean => {
    if (props.hcLabelSyncEnabled !== undefined) return props.hcLabelSyncEnabled;
    const local = localHcSync();
    if (local !== null) return local;
    const hub = (props.hub ?? null) as (SingleProcessHub & HubDrawerExtensions) | null;
    const getEnabled = hub?.getHcLabelSyncEnabled;
    if (typeof getEnabled === "function") {
      try {
        return getEnabled.call(hub) !== false;
      } catch {
        return true;
      }
    }
    return true;
  };

  const toggleHcLabelSync = async (): Promise<void> => {
    const next = !hcLabelEnabled();
    const hub = (props.hub ?? null) as (SingleProcessHub & HubDrawerExtensions) | null;
    const setEnabled = hub?.setHcLabelSyncEnabled;
    if (typeof setEnabled === "function") {
      try {
        const applied = await setEnabled.call(hub, next);
        const value = typeof applied === "boolean" ? applied : next;
        localHcSync.set(value);
        props.onChangeHcLabelSync?.(value);
      } catch {
        identityNotice.set("同步开关未更新，请稍后重试。");
      }
      return;
    }
    localHcSync.set(next);
    props.onChangeHcLabelSync?.(next);
  };

  const saveIdentity = async (node: CanvasNodeItem): Promise<void> => {
    if (identitySaving()) return;
    const alias = bareAlias(identityAliasDraft());
    if (!/^[a-z0-9][a-z0-9_-]{1,23}$/i.test(alias)) {
      identityError.set("别名需为 2–24 位字母、数字、- 或 _");
      return;
    }
    identityError.set(null);
    const duty = identityDutyDraft().trim();
    const actorId = props.actor?.id ?? node.id;
    const address = props.actor?.address?.trim() || node.addr;
    const factoryId = identityFactoryDraft();
    const hub = (props.hub ?? null) as (SingleProcessHub & HubDrawerExtensions) | null;
    const upsert = hub?.upsertActorIdentity;
    if (props.onUpdateActorIdentity === undefined && typeof upsert !== "function") {
      identityNotice.set("当前连接暂不支持保存身份。");
      return;
    }
    identitySaving.set(true);
    identityNotice.set(null);
    try {
      const request = buildIdentityUpsertInput({ actorId, address, alias, duty, factoryId });
      if (props.onUpdateActorIdentity !== undefined) {
        await props.onUpdateActorIdentity({
          actorId,
          alias,
          duty,
          factoryId: request.factoryId ?? "",
        });
      } else if (typeof upsert === "function" && hub !== null) {
        const result = await upsert.call(hub, request);
        if (!result.ok) {
          identityNotice.set(
            detailMode()
              ? `身份保存失败（${result.code}），请稍后重试。`
              : "身份保存失败，请稍后重试。",
          );
          return;
        }
      }
      identityAliasDraft.set(alias);
      identityNotice.set(hcLabelEnabled() ? "已保存身份与职责，默认同步至 hc label。" : "已保存身份与职责。");
    } catch {
      identityNotice.set("身份保存失败，请稍后重试。");
    } finally {
      identitySaving.set(false);
    }
  };

  const adoptExternal = async (node: CanvasNodeItem): Promise<void> => {
    if (adoptingExternal()) return;
    const actorId = props.actor?.id ?? node.id;
    const address = props.actor?.address?.trim() || node.addr;
    const alias = bareAlias(identityAliasDraft()) || bareAlias(props.actor?.alias ?? "");
    const duty = identityDutyDraft().trim() || props.actor?.duty;
    const factoryId = identityFactoryDraft();
    const hub = (props.hub ?? null) as (SingleProcessHub & HubDrawerExtensions) | null;
    const adoptFn = hub?.adoptExternalActor;
    if (props.onAdoptExternalActor === undefined && typeof adoptFn !== "function") {
      identityNotice.set("当前连接暂不支持认领外部终端。");
      return;
    }
    adoptingExternal.set(true);
    identityNotice.set(null);
    try {
      const request = buildAdoptExternalInput({
        address,
        ...(alias ? { alias } : {}),
        ...(duty ? { duty } : {}),
        factoryId,
      });
      if (props.onAdoptExternalActor !== undefined) {
        await props.onAdoptExternalActor({ actorId, ...request });
      } else if (typeof adoptFn === "function" && hub !== null) {
        const result = await adoptFn.call(hub, request);
        if (!result.ok) {
          identityNotice.set(
            detailMode()
              ? `认领未完成（${result.code}），请稍后重试。`
              : "认领未完成，请稍后重试。",
          );
          return;
        }
      }
      identityNotice.set(alias ? `已认领 @${alias}，允许派活。` : "已认领，允许派活。");
    } catch {
      identityNotice.set("认领未完成，请稍后重试。");
    } finally {
      adoptingExternal.set(false);
    }
  };

  const pendingCount = () => {
    const mind = props.mind;
    if (mind === null) return 0;
    return mind.candidates.filter((item) => item.status === "pending").length;
  };

  effect(() => {
    if (!isVisible() || props.escapeDisabled) return;
    return keymap.bind("escape", () => props.onClose());
  });

  const headerTitle = () => {
    if (isMemoryMode()) {
      return "项目偏好与经验";
    }
    if (showMind() && props.mind !== null) {
      return detailMode() ? props.mind.label : "项目偏好与经验";
    }
    if (showCollab() && props.pair != null) {
      const route = pairHeaderRoute();
      return (
        <>
          {`${route.from} `}
          <DecorativeGlyph glyph={route.sym} />
          {` ${route.to}`}
        </>
      );
    }
    if (props.node !== null) {
      return `${nodeRoleText(props.node)} · ${props.node.title}`;
    }
    return "";
  };

  const headerSub = () => {
    if (isMemoryMode() && props.memoryPanelProps !== undefined) {
      return props.memoryPanelProps.scopes.find((scope) => scope.id === props.memoryPanelProps?.scopeId)?.label ?? "";
    }
    if (showMind() && props.mind !== null) {
      return detailMode()
        ? `Mindcore 0.7.0 · rev ${props.mind.rev} · ${pendingCount()} 条 capture 待归并`
        : `已记住 ${props.mind.cognitionCount} 条偏好 · ${pendingCount()} 条新经验等你点头`;
    }
    if (showCollab()) {
      return `${scopedExchanges().length} 条往来 · 按时间倒序`;
    }
    if (props.node !== null) {
      return detailMode()
        ? `${props.node.harness} · ${props.node.worktree} · ${props.node.addr} · 已运行 ${nodeElapsed(props.node)}`
        : `${nodeRoleText(props.node)} · 已耗时 ${nodeElapsed(props.node)}`;
    }
    return "";
  };

  const formatCount = (value: number | null | undefined): string =>
    value === null || value === undefined || !Number.isFinite(value) ? "—" : value.toLocaleString();

  const currentStep = (): string | null => {
    const step = props.actor?.currentStep;
    return typeof step === "string" && step.trim() !== "" ? step : null;
  };

  const sendSteer = async (node: CanvasNodeItem): Promise<void> => {
    const prompt = steerDraft().trim();
    if (prompt === "" || steerSending()) return;
    const hub = props.hub as (SingleProcessHub & HubDrawerExtensions) | null | undefined;
    const steerActor = hub?.steerActor;
    if (typeof steerActor !== "function") {
      steerNotice.set("补充指示未发送：当前连接不支持发送补充指示。");
      return;
    }
    steerSending.set(true);
    steerNotice.set(null);
    try {
      const steerAddress = props.actor?.address?.trim() || node.addr;
      const result = await steerActor.call(hub, steerAddress, prompt);
      if (result.ok && result.value.sent) {
        steerDraft.set("");
        steerNotice.set("已发送补充指示");
      } else if (result.ok) {
        steerNotice.set("补充指示未发送，团队当前未接收。");
      } else {
        steerNotice.set(
          detailMode()
            ? `补充指示发送失败（${result.code}），请稍后重试。`
            : "补充指示发送失败，请稍后重试。",
        );
      }
    } catch {
      steerNotice.set("补充指示发送失败，请稍后重试。");
    } finally {
      steerSending.set(false);
    }
  };

  const retryRefusal = async (notice: SceneRefusalNoticeIR): Promise<void> => {
    const onRetry = props.onRetryRefusal;
    if (
      !notice.retryable ||
      typeof onRetry !== "function" ||
      props.refusalRetryAvailable === false ||
      refusalRetrying()
    ) {
      return;
    }
    refusalRetrying.set(true);
    refusalRetryError.set(null);
    try {
      // Only clear the refusal after the caller's real re-dispatch reports admission.
      if (await onRetry()) {
        const hub = props.hub as (SingleProcessHub & HubDrawerExtensions) | null | undefined;
        const clearLatest = hub?.clearLatestRefusal;
        if (typeof clearLatest === "function") clearLatest.call(hub);
        dismissedRefusal.set(notice);
      } else {
        refusalRetryError.set("重试未完成，请重新发送上一条消息。");
      }
    } catch {
      refusalRetryError.set("重试未完成，请重新发送上一条消息。");
    } finally {
      refusalRetrying.set(false);
    }
  };

  const renderRefusalBanner = () => {
    const hub = (props.hub ?? null) as (SingleProcessHub & HubDrawerExtensions) | null;
    const getLatest = hub?.getLatestRefusal;
    const notice = props.refusalNotice ?? (typeof getLatest === "function" ? getLatest.call(hub) : null);
    if (notice === null || dismissedRefusal() === notice) return null;
    const canRetry =
      notice.retryable &&
      typeof props.onRetryRefusal === "function" &&
      props.refusalRetryAvailable !== false;
    return (
      <View
        testID="refusal-banner"
        role="alert"
        class="flex-row flex-wrap items-center justify-between gap-2 border-b border-edge bg-surface px-4 py-2"
      >
        {detailMode() ? (
          <View class="min-w-0 flex-1 gap-0.5">
            <Text testID="refusal-code" class="text-(length:--text-label) font-semibold text-warn">
              {notice.code}
            </Text>
            <Text class="text-(length:--text-label) text-ink-dim">
              {notice.retryable ? `可安全重试 · ${notice.message}` : `暂不可直接重试 · ${notice.message}`}
            </Text>
          </View>
        ) : (
          <Text testID="refusal-summary" class="min-w-0 flex-1 text-(length:--text-copy) text-ink">
            {refusalLayer1Copy(notice.code)}
          </Text>
        )}
        <View class="shrink-0 flex-row flex-wrap items-center gap-1.5">
          {canRetry ? (
            <Button
              testID="refusal-retry"
              disabled={refusalRetrying()}
              onPress={() => void retryRefusal(notice)}
              class={`min-h-7 items-center justify-center rounded-(--radius-sm) border border-warn bg-surface-raised px-2.5 py-0.5 disabled:opacity-40 ${focusRing}`}
            >
              <Text class="text-(length:--text-label) font-semibold text-warn">
                {refusalRetrying() ? "重试中……" : "重试"}
              </Text>
            </Button>
          ) : null}
          {!notice.retryable ? (
            <Text testID="refusal-guidance" class="text-(length:--text-label) text-ink-dim">
              请调整后重新发送。
            </Text>
          ) : !canRetry ? (
            <Text testID="refusal-guidance" class="text-(length:--text-label) text-ink-dim">
              请重新发送上一条消息。
            </Text>
          ) : null}
          {refusalRetryError() !== null ? (
            <Text testID="refusal-retry-error" class="text-(length:--text-label) text-warn">
              {refusalRetryError()}
            </Text>
          ) : null}
          <Button
            testID="refusal-dismiss"
            onPress={() => dismissedRefusal.set(notice)}
            class={`min-h-7 items-center justify-center rounded-(--radius-sm) border border-edge px-2 py-0.5 ${focusRing}`}
          >
            <Text class="text-(length:--text-label) text-ink-faint">收起</Text>
          </Button>
        </View>
      </View>
    );
  };

  const copyResumeToken = async (token: string): Promise<void> => {
    const result = await copyGuideCommand({ command: token }, Clipboard);
    copyState.set({
      token,
      label:
        result === "copied"
          ? COPIED_LABEL
          : result === "unconfirmed"
            ? COPY_UNCONFIRMED_LABEL
            : COPY_FAILED_LABEL,
    });
  };

  const renderToolCalls = () => {
    const calls = props.actor?.recentToolCalls ?? [];
    return (
      <View
        testID="tool-call-update-section"
        class="gap-2"
      >
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-(length:--text-label) font-semibold text-ink-dim">最近工具调用</Text>
          <Text class="text-(length:--text-label) text-ink-faint">点击条目展开 diff</Text>
        </View>
        {calls.length === 0 ? (
          <Text class="text-(length:--text-label) text-ink-faint">—</Text>
        ) : (
          <View class="gap-2">
            {calls.map((call) => {
              const expanded = expandedToolIds()[call.id] === true;
              const pillWrap =
                call.status === "completed"
                  ? "border-positive bg-surface"
                  : call.status === "failed"
                    ? "border-danger bg-surface"
                    : call.status === "running"
                      ? "border-accent bg-bubble"
                      : "border-edge bg-surface";
              const pillText =
                call.status === "completed"
                  ? "text-positive"
                  : call.status === "failed"
                    ? "text-danger"
                    : call.status === "running"
                      ? "text-accent"
                      : "text-ink-dim";
              return (
                <View
                  testID={`tool-call-${call.id}`}
                  class="gap-1.5 rounded-(--radius-sm) bg-surface"
                >
                  <Button
                    testID={`tool-call-toggle-${call.id}`}
                    accessibilityState={{ expanded }}
                    onPress={() =>
                      expandedToolIds.set({
                        ...expandedToolIds(),
                        [call.id]: !expanded,
                      })
                    }
                    class={`min-h-8 w-full flex-row items-center justify-between gap-2 rounded-(--radius-sm) px-2.5 py-1 text-left ${focusRing}`}
                  >
                    <Text class="min-w-0 flex-1 text-(length:--text-label) font-semibold text-ink">
                      {call.name}
                    </Text>
                    <View class="shrink-0 flex-row items-center gap-1.5">
                      {call.exitCode !== undefined ? (
                        <Text class="text-(length:--text-label) text-ink-faint">
                          {`exit ${call.exitCode}`}
                        </Text>
                      ) : null}
                      <View class={`rounded-(--radius-full) border px-2 py-0.5 ${pillWrap}`}>
                        <Text class={`text-(length:--text-label) font-semibold ${pillText}`}>
                          {call.status}
                        </Text>
                      </View>
                    </View>
                  </Button>
                  {expanded ? (
                    call.diff !== undefined && call.diff !== "" ? (
                      <View
                        testID={`tool-call-diff-${call.id}`}
                        class="gap-0.5 rounded-(--radius-sm) bg-code-bg px-2.5 py-1.5"
                      >
                        {call.diff.split("\n").map((line) => (
                          <Text
                            class={`text-(length:--text-label) ${
                              line.startsWith("+")
                                ? "text-positive"
                                : line.startsWith("-")
                                  ? "text-danger"
                                  : "text-ink-dim"
                            }`}
                          >
                            {line}
                          </Text>
                        ))}
                      </View>
                    ) : (
                      <Text class="px-2.5 pb-1 text-(length:--text-label) text-ink-faint">—</Text>
                    )
                  ) : null}
                </View>
              );
            })}
          </View>
        )}
      </View>
    );
  };

  const renderUsageView = (node: CanvasNodeItem) => {
    const usage = props.actor?.usage;
    const used = usage?.contextWindowUsed ?? null;
    const size = usage?.contextWindowSize ?? null;
    const pct =
      used !== null && size !== null && size > 0
        ? Math.min(100, Math.max(0, Math.round((used / size) * 100)))
        : null;
    const token = props.actor?.resumeToken ?? "";
    const copy = copyState();
    const resumeLabel =
      copy !== null && copy.token === token ? copy.label : `${token} · 复制`;
    const branch = props.actor?.branch ?? node.worktree;
    return (
      <View
        testID="usage-view-section"
        class="gap-2"
      >
        <Text class="text-(length:--text-label) font-semibold text-ink-dim">用量</Text>
        <View class="gap-1">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-(length:--text-label) text-ink">
              {`上下文 ${formatCount(used)} / ${formatCount(size)}`}
            </Text>
            <Text testID="usage-context-pct" class="text-(length:--text-label) text-ink-dim">
              {pct !== null ? `${pct}%` : "—"}
            </Text>
          </View>
          <View class="h-1.5 w-full overflow-hidden rounded-(--radius-full) border border-edge bg-code-bg">
            {pct !== null ? (
              <View
                testID="usage-context-bar"
                class="h-full bg-accent"
                style={{ width: `${pct}%` }}
              />
            ) : null}
          </View>
        </View>
        <View class="gap-1.5">
          <KvRow label="inputTokens" value={formatCount(usage?.inputTokens)} />
          <KvRow label="outputTokens" value={formatCount(usage?.outputTokens)} />
          <KvRow label="cacheReadTokens" value={formatCount(usage?.cacheReadTokens)} />
          <KvRow label="cacheWriteTokens" value={formatCount(usage?.cacheWriteTokens)} />
          <KvRow label="reasoningTokens" value={formatCount(usage?.reasoningTokens)} />
          <KvRow
            label="costUsd"
            value={usage?.costUsd !== null && usage?.costUsd !== undefined ? `$${usage.costUsd}` : "—"}
          />
          <View class="flex-row items-start gap-2">
            <Text style={{ numberOfLines: 1 }} class="shrink-0 text-(length:--text-label) text-ink-faint">
              resumeToken
            </Text>
            {token !== "" ? (
              <Button
                testID="resume-token-copy"
                onPress={() => void copyResumeToken(token)}
                class={`min-h-6 min-w-0 flex-1 items-start rounded-(--radius-sm) px-1 py-0.5 text-left ${focusRing}`}
              >
                <Text class="text-(length:--text-label) text-accent">{resumeLabel}</Text>
              </Button>
            ) : (
              <Text testID="resume-token-empty" class="text-(length:--text-label) text-ink">
                —
              </Text>
            )}
          </View>
          <KvRow label="hc address" value={props.actor?.address ?? node.addr} />
          <KvRow label="branch" value={branch && branch !== "未提供" && branch !== "未标注" ? branch : "—"} />
        </View>
      </View>
    );
  };

  const isExternalActor = () =>
    props.actor?.kind === "external_hc" || props.actor?.role === "external";

  const actorIdentitySection = (node: CanvasNodeItem) => {
    const drawerActorId = props.actor?.id ?? null;
    return (
      <View testID="actor-identity-section" class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-(length:--text-label) font-semibold text-ink-dim">
            身份与职责
          </Text>
          <Text class="text-(length:--text-label) text-ink-faint">
            {props.actor?.machineId ?? node.factoryId}
          </Text>
        </View>
        <View testID="identity-factory-section" class="gap-1.5">
          <Text class="text-(length:--text-label) text-ink-faint">归属项目（共享项目记忆与团队分工）</Text>
          <View class="flex-row flex-wrap gap-1.5">
            {drawerFactoryChoices(props.factories, props.actor?.factoryId ?? null).map((choice) => {
              const selected = identityFactoryDraft() === choice.id;
              const testId = choice.id === null ? "identity-factory-none" : `identity-factory-${safeDomId(choice.id)}`;
              return (
                <Button
                  testID={testId}
                  accessibilityState={{ selected }}
                  onPress={() => identityFactoryDraft.set(choice.id)}
                  class={`min-h-7 items-center justify-center rounded-(--radius-full) border px-2.5 py-0.5 hover:bg-surface-hover ${focusRing} ${
                    selected ? "border-accent bg-bubble" : "border-edge bg-surface"
                  }`}
                >
                  <Text class={`text-(length:--text-label) ${selected ? "font-semibold text-accent" : "text-ink-dim"}`}>
                    {choice.label}
                  </Text>
                </Button>
              );
            })}
          </View>
        </View>
        <View class="gap-1">
          <Text class="text-(length:--text-label) text-ink-faint">@别名</Text>
          <Input
            testID="identity-alias-input"
            accessibilityLabel="别名"
            placeholder="例如：factory-lead"
            value={identityAliasDraft()}
            onChange={(event) => identityAliasDraft.set(event.value)}
            class="min-h-8 w-full rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-2.5 py-1 text-(length:--text-label) text-ink"
          />
        </View>
        <View class="gap-1">
          <Text class="text-(length:--text-label) text-ink-faint">一句话职责</Text>
          <Input
            testID="identity-duty-input"
            accessibilityLabel="一句话职责"
            placeholder="例如：统筹 inbox 与跨项目协作"
            value={identityDutyDraft()}
            onChange={(event) => identityDutyDraft.set(event.value)}
            onSubmit={() => void saveIdentity(node)}
            class="min-h-8 w-full rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-2.5 py-1 text-(length:--text-label) text-ink"
          />
        </View>
        {identityError() !== null ? (
          <Text testID="identity-alias-error" class="text-(length:--text-label) text-danger">
            {identityError()}
          </Text>
        ) : null}
        <View class="flex-row flex-wrap items-center gap-2">
          <Button
            testID="identity-save"
            disabled={identitySaving()}
            onPress={() => void saveIdentity(node)}
            class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-2.5 py-1 hover:bg-surface-hover disabled:opacity-40 ${focusRing}`}
          >
            <Text class="text-(length:--text-label) font-semibold text-ink">
              {identitySaving() ? "保存中..." : "保存身份"}
            </Text>
          </Button>
          {props.onOpenActorSubCanvas !== undefined && drawerActorId !== null ? (
            <Button
              testID="brief-open-subcanvas"
              onPress={() => props.onOpenActorSubCanvas?.(drawerActorId)}
              class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge px-2.5 py-1 hover:bg-surface-hover ${focusRing}`}
            >
              <View class="flex-row items-center gap-1">
                <Text class="text-(length:--text-label) text-accent">进入专属子画布</Text>
                <DecorativeGlyph glyph="↗" class="text-(length:--text-label) text-accent" />
              </View>
            </Button>
          ) : null}
        </View>
        {identityNotice() !== null ? (
          <Text testID="identity-save-notice" class="text-(length:--text-label) text-ink-dim">
            {identityNotice()}
          </Text>
        ) : null}
      </View>
    );
  };

  const hcLabelSyncSection = () => (
    <View testID="hc-label-sync-section" class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3">
      <View class="flex-row flex-wrap items-center justify-between gap-2">
        <View class="flex-row items-center gap-1">
          <Text class="text-(length:--text-label) text-ink-dim">默认同步至 hc label：</Text>
          <Text testID="hc-label-sync-status" class="text-(length:--text-label) font-semibold text-accent">
            {hcLabelEnabled() ? "开启" : "关闭"}
          </Text>
        </View>
        <View class="flex-row items-center gap-2">
          <Button
            testID="hc-label-sync-toggle"
            onPress={() => void toggleHcLabelSync()}
            class={`min-h-7 items-center justify-center rounded-(--radius-sm) border border-edge bg-surface-raised px-2 py-0.5 hover:bg-surface-hover ${focusRing}`}
          >
            <Text class="text-(length:--text-label) text-ink-dim">
              {hcLabelEnabled() ? "关闭" : "开启"}
            </Text>
          </Button>
          {props.onOpenSettings !== undefined ? (
            <Button
              testID="hc-label-open-settings"
              onPress={() => props.onOpenSettings?.()}
              class={`min-h-7 items-center justify-center rounded-(--radius-sm) px-1.5 py-0.5 hover:bg-surface-hover ${focusRing}`}
            >
              <Text class="text-(length:--text-label) text-accent">去设置</Text>
            </Button>
          ) : null}
        </View>
      </View>
      <Text class="text-(length:--text-label) text-ink-faint">
        {props.actor?.hcLabelSynced !== undefined
          ? props.actor.hcLabelSynced
            ? "该节点已写入 mstar.alias / mstar.duty"
            : "该节点尚未写入 mstar.alias / mstar.duty"
          : hcLabelEnabled()
            ? "已开启 · 自动写入 mstar.alias / mstar.duty"
            : "已暂停 · 仅更新本地 mstar-store"}
      </Text>
      <View class="rounded-(--radius-sm) bg-code-bg px-2.5 py-1.5">
        <Text class="text-(length:--text-label) text-ink-dim">
          {`mstar.alias="${bareAlias(identityAliasDraft())}" · mstar.duty="${identityDutyDraft()}"`}
        </Text>
      </View>
    </View>
  );

  const terminalTailSection = (node: CanvasNodeItem) => (
    <View testID="external-terminal-tail-section" class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3">
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-(length:--text-label) font-semibold text-ink-dim">终端尾行</Text>
        {props.onRefreshExternalTerminalTail !== undefined ? (
          <Button
            testID="external-terminal-tail-refresh"
            onPress={() => props.onRefreshExternalTerminalTail?.()}
            class={`min-h-7 items-center justify-center rounded-(--radius-sm) border border-edge bg-surface-raised px-2.5 py-0.5 hover:bg-surface-hover ${focusRing}`}
          >
            <Text class="text-(length:--text-label) text-accent">刷新</Text>
          </Button>
        ) : null}
      </View>
      <View class="rounded-(--radius-sm) bg-code-bg px-2.5 py-1.5">
        <Text
          testID="external-terminal-tail-text"
          class="text-(length:--text-label) font-mono text-ink-dim"
        >
          {terminalTailDisplayText(
            props.externalTerminalTail,
            props.externalTerminalTail == null ? node.snippet : undefined,
          )}
        </Text>
      </View>
    </View>
  );

  const nextActionText = (node: CanvasNodeItem): string => {
    if (node.status === "blocked") return "处理当前阻塞后再继续推进。";
    if (node.status === "done") return "核对结果后决定是否交付。";
    if (node.status === "attention") return "查看待拍板事项并确认下一步。";
    return "等待团队继续推进，需要时可补充指示调整方向。";
  };

  const renderBriefBody = (node: CanvasNodeItem) => {
    const isBlocked = () => node.status === "blocked";
    const filesText = () =>
      node.files.length > 0 ? node.files.join(", ") : "无";
    const actorAlias = bareAlias(props.actor?.alias ?? "");
    const diffText = () =>
      node.diff.length > 0 ? node.diff : "（无改动）";

    return (
      <View class="gap-3">
        {isTakingOverNode(node) ? (
          <View
            testID="taking-over-banner"
            class="gap-2 rounded-(--radius-md) border border-accent bg-bubble p-3"
          >
            <Text class="text-(length:--text-label) font-semibold text-accent">
              你正在亲自处理，自动推进已暂停
            </Text>
            <Text testID="taking-over-code" class="text-(length:--text-label) text-ink-dim">
              {detailMode()
                ? "处于 TAKING_OVER 状态，自动派活已暂缓，写入 0 次。"
                : "自动派活已暂缓，不会写入内容。"}
            </Text>
            <Button
              testID="taking-over-hand-back"
              onPress={() => {
                if (props.onHandBack) props.onHandBack(node);
                else props.onTakeoverHerdr(node);
              }}
              class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-accent bg-surface px-3 py-1 ${focusRing}`}
            >
              <Text class="text-(length:--text-label) font-semibold text-accent">
                交还给团队
              </Text>
            </Button>
          </View>
        ) : null}

        {props.actor?.adoptionMode === "readonly_external" ? (
          <View
            testID="adopt-external-section"
            class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3"
          >
            <Text class="text-(length:--text-label) font-semibold text-ink">
              默认只读 · 尚未认领
            </Text>
            <Text class="text-(length:--text-label) text-ink-dim">
              {`外部手动开启的终端禁止盲写。认领后允许${assistantName()}直接向 @${bareAlias(props.actor.alias ?? "") || props.actor.id} 派活。`}
            </Text>
            <Button
              testID="adopt-external-btn"
              disabled={adoptingExternal()}
              onPress={() => void adoptExternal(node)}
              class={`min-h-9 items-center justify-center rounded-(--radius-sm) bg-accent px-3 py-1.5 disabled:opacity-40 ${focusRing}`}
            >
              <Text class="text-(length:--text-label) font-semibold text-primary-ink">
                {adoptingExternal() ? "认领中..." : "认领并允许派活"}
              </Text>
            </Button>
          </View>
        ) : null}

        <View
          testID="brief-identity"
          class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3"
        >
          <View class="flex-row items-center justify-between gap-2">
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-(length:--text-heading) font-semibold text-ink">
                {nodeRoleText(node)}
              </Text>
              <Text class="text-(length:--text-label) text-ink-faint">
                {node.title}
              </Text>
            </View>
            <View
              class={`rounded-(--radius-full) border px-2 py-0.5 ${STATUS_PILL_WRAP[node.status]}`}
            >
              <Text
                class={`text-(length:--text-label) font-semibold ${STATUS_PILL_TEXT[node.status]}`}
              >
                {isTakingOverNode(node) ? (
                  <>
                    <DecorativeGlyph glyph="⏸" />
                    {" 你正在亲自处理"}
                  </>
                ) : (
                  <>
                    <DecorativeGlyph glyph={STATUS_SYMBOL[node.status]} />
                    {` ${bossStatusLabel(node.status, detailMode())}`}
                  </>
                )}
              </Text>
            </View>
          </View>
          <View class="gap-1 px-0.5">
            <KvRow label="@别名" value={actorAlias === "" ? "—" : `@${actorAlias}`} />
            <KvRow label="分工" value={`${nodeRoleText(node)}（${node.title}）`} />
            <KvRow label="已耗时" value={nodeElapsed(node)} />
          </View>
        </View>

        {isExternalActor() ? terminalTailSection(node) : null}

        <View
          testID="brief-conclusion"
          class={`gap-1.5 rounded-(--radius-md) border bg-surface p-3 ${
            isBlocked() ? "border-danger" : "border-edge"
          }`}
        >
          <Text
            class={`text-(length:--text-label) font-semibold ${
              isBlocked() ? "text-danger" : "text-ink-dim"
            }`}
          >
            {isBlocked() ? "当前阻塞" : "一句话结论"}
          </Text>
          <Text class="text-(length:--text-copy) text-ink">
            {stripMstarIntentBlock(node.brief)}
          </Text>
        </View>

        <View
          testID="brief-next-action"
          class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3"
        >
          <Text class="text-(length:--text-label) font-semibold text-ink-dim">
            下一步动作
          </Text>
          {currentStep() !== null ? (
            <View testID="brief-current-step" class="rounded-(--radius-sm) bg-surface-raised px-2.5 py-1.5">
              <KvRow label="当前进展" value={currentStep()!} />
            </View>
          ) : (
            <Text class="text-(length:--text-copy) text-ink">
              {nextActionText(node)}
            </Text>
          )}
          {node.status === "running" && !isTakingOverNode(node) ? (
            <View
              testID="steer-section"
              class="gap-1.5 border-t border-dashed border-edge pt-2"
            >
              <Text class="text-(length:--text-label) text-ink-faint">
                {detailMode() ? "补充指示 · Session.steer" : "补充指示"}
              </Text>
              <View class="flex-row items-center gap-2">
                <Input
                  testID="steer-input"
                  accessibilityLabel="补充指示"
                  placeholder="例如：先补深色对比……"
                  value={steerDraft()}
                  readonly={steerSending()}
                  onChange={(event) => steerDraft.set(event.value)}
                  onSubmit={() => void sendSteer(node)}
                  class="min-h-8 min-w-0 flex-1 rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-2.5 py-1 text-(length:--text-label) text-ink"
                />
                <Button
                  testID="steer-send"
                  disabled={steerSending() || steerDraft().trim() === ""}
                  onPress={() => void sendSteer(node)}
                  class={`min-h-8 shrink-0 items-center justify-center rounded-(--radius-sm) bg-accent px-3 py-1 disabled:opacity-40 ${focusRing}`}
                >
                  <Text class="text-(length:--text-label) font-semibold text-primary-ink">
                    {steerSending() ? "发送中……" : "发送"}
                  </Text>
                </Button>
              </View>
              {steerNotice() !== null ? (
                <Text testID="steer-notice" class="text-(length:--text-label) text-ink-dim">
                  {steerNotice()}
                </Text>
              ) : null}
            </View>
          ) : null}
        </View>

        {props.l2Card !== null ? (
          <View testID="brief-inline-l2">
            <L2DecisionCard
              card={props.l2Card}
              compact
              detailMode={detailMode()}
              onSelectOption={props.onSelectL2Option}
              onConfirm={props.onConfirmL2}
              onConfirmFocus={props.onConfirmFocus}
            />
          </View>
        ) : null}

        <View
          testID="brief-exits"
          class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3"
        >
          <Text class="text-(length:--text-label) font-semibold text-ink-dim">
            快捷出口
          </Text>
          {drawerPrLinkLabel(props.actor) !== null ? (
            <Button
              testID="brief-pr-link"
              onPress={() => {
                const prRef = props.actor?.prRef?.trim() ?? "";
                const previewUrl = props.actor?.previewUrl?.trim() || undefined;
                if (props.onOpenPrLink !== undefined) {
                  props.onOpenPrLink(prRef, previewUrl);
                } else {
                  props.onOpenMStarView(node);
                }
              }}
              class={`min-h-9 w-full items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-3 py-1.5 ${focusRing}`}
            >
              <Text class="text-(length:--text-label) font-semibold text-accent">
                {drawerPrLinkLabel(props.actor)!}
              </Text>
            </Button>
          ) : null}
          <Button
            testID="brief-open-mstar-view"
            disabled={!node.hasMStarView}
            onPress={() => props.onOpenMStarView(node)}
            class={`min-h-9 w-full items-center justify-center rounded-(--radius-sm) bg-accent px-3 py-1.5 disabled:opacity-40 ${focusRing}`}
          >
            <Text class="text-(length:--text-label) font-semibold text-primary-ink">
              {detailMode() ? "打开在线预览 · MStar View" : "打开在线预览"}
            </Text>
          </Button>
          {!node.hasMStarView ? (
            <Text
              testID="brief-mstar-unavailable"
              class="text-(length:--text-label) text-ink-faint"
            >
              当前节点暂无在线预览，暂时无法打开。
            </Text>
          ) : null}
          <View class="flex-row items-center gap-2">
            <Button
              testID="brief-takeover-herdr"
              onPress={() => {
                if (isTakingOverNode(node)) {
                  if (props.onHandBack) props.onHandBack(node);
                  else props.onTakeoverHerdr(node);
                } else {
                  props.onTakeoverHerdr(node);
                }
              }}
              class={`min-h-9 flex-1 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-2.5 py-1.5 ${focusRing}`}
            >
              <Text class="text-(length:--text-label) font-semibold text-ink">
                {isTakingOverNode(node)
                  ? "交还给团队"
                  : detailMode()
                    ? "我来亲自接手 · Herdr"
                    : "我来亲自接手"}
              </Text>
            </Button>
            <Button
              testID="brief-jump-mind"
              disabled={props.mind === null}
              onPress={() => props.onChangeMode("mind")}
              class={`min-h-9 flex-1 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-2.5 py-1.5 disabled:opacity-40 ${focusRing}`}
            >
              <Text class="text-(length:--text-label) font-semibold text-ink">
                查看项目记住的偏好
              </Text>
            </Button>
          </View>
        </View>

        <View class="rounded-(--radius-md) border border-edge bg-surface">
          <Button
            testID="brief-tech-toggle"
            accessibilityState={{ expanded: isTechExpanded(node.id) }}
            onPress={() => toggleTech(node.id)}
            class={`min-h-9 w-full flex-row items-center justify-between gap-2 rounded-(--radius-md) px-3 py-2 text-left hover:bg-surface-hover ${focusRing}`}
          >
            <Text class="min-w-0 flex-1 text-(length:--text-label) font-semibold text-ink-dim">
              展开详情
            </Text>
            <DecorativeGlyph
              glyph={isTechExpanded(node.id) ? "▲" : "▼"}
              class="shrink-0 text-(length:--text-label) text-ink-faint"
            />
          </Button>

          {isTechExpanded(node.id) ? (
            <View
              testID="brief-tech-body"
              class="gap-3 border-t border-edge bg-surface-raised p-3"
            >
              {actorIdentitySection(node)}
              {hcLabelSyncSection()}

              <View class="gap-1.5 rounded-(--radius-sm) bg-surface px-2.5 py-1.5">
                <KvRow
                  label="mstar.alias"
                  value={bareAlias(identityAliasDraft()) !== "" ? `@${bareAlias(identityAliasDraft())}` : "—"}
                />
                <KvRow label="驱动引擎" value={`${node.harness} · ${node.model}`} />
                <KvRow label="执行设备" value={props.actor?.machineId ?? "—"} />
                <KvRow label="hc 地址" value={node.addr} />
                <KvRow label="分支 / worktree" value={node.worktree} />
                <KvRow label="变更文件" value={filesText()} />
              </View>

              <View testID="project-mind-mcp-section" class="gap-1.5">
                <Text class="text-(length:--text-label) font-semibold text-ink-dim">共享项目记忆与 MCP</Text>
                <Text testID="project-shared-memory" class="text-(length:--text-label) text-ink">
                  {props.mind !== null
                    ? `共享项目记忆：已加载 ${props.mind.cognitionCount} 条偏好与判断`
                    : "共享项目记忆：未提供"}
                </Text>
                <Text testID="project-mcp-status" class="text-(length:--text-label) text-ink">
                  {factoryMcpStatusText(props.sceneMemory)}
                </Text>
                {props.sceneMemory?.mcpCommandHint !== undefined && props.sceneMemory.mcpCommandHint.trim() !== "" ? (
                  <Text testID="project-mcp-hint" class="text-(length:--text-label) font-mono text-ink-faint">
                    {props.sceneMemory.mcpCommandHint}
                  </Text>
                ) : null}
                {formatHarnessSummaryText(props.harnessSummary) !== null ? (
                  <Text testID="project-harness-summary" class="text-(length:--text-label) text-ink">
                    {formatHarnessSummaryText(props.harnessSummary)!}
                  </Text>
                ) : null}
              </View>

              <View class="gap-1">
                <Text class="text-(length:--text-label) font-semibold text-ink-faint">
                  git status / diff 摘要
                </Text>
                <View class="rounded-(--radius-sm) bg-code-bg p-2">
                  <Text class="text-(length:--text-label) text-ink-dim">
                    {diffText()}
                  </Text>
                </View>
              </View>

              {renderToolCalls()}
              {renderUsageView(node)}
              {!isExternalActor() ? terminalTailSection(node) : null}
            </View>
          ) : null}
        </View>
      </View>
    );
  };

  const renderMindBody = (mind: MindcoreNodeSnapshot) => (
    <View class="gap-3">
      {!detailMode() ? (
        <View class="gap-1.5 rounded-(--radius-md) border border-edge bg-surface p-3">
          <Text class="text-(length:--text-label) font-semibold text-ink-dim">项目偏好与经验</Text>
          <Text class="text-(length:--text-label) text-ink-dim">
            团队在工作中总结的新经验会先放在这里等你点头，记住后的偏好会同步到团队，也可以同步用到其他项目。
          </Text>
        </View>
      ) : null}

      {detailMode() ? (
      <View class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="min-w-0 flex-1 text-(length:--text-label) font-semibold text-ink-dim">
            跨平台多进程接入（零 Unix Socket · 零 daemon）
          </Text>
          <View
            testID="mind-live-badge"
            class={`shrink-0 rounded-(--radius-full) border px-2 py-0.5 ${
              mind.liveConnected
                ? "border-positive bg-surface-raised"
                : "border-warn bg-surface-raised"
            }`}
          >
            <Text
              class={`text-(length:--text-label) font-semibold ${
                mind.liveConnected ? "text-positive" : "text-warn"
              }`}
            >
              {mind.liveConnected
                ? mind.rev === 0 && mind.cognitionCount === 0 && mind.candidates.length === 0
                  ? "已检测到句柄 · 快照同步待接入"
                  : (
                      <>
                        <DecorativeGlyph glyph="●" />
                        {" 已连接实时句柄"}
                      </>
                    )
                : (
                    <>
                      <DecorativeGlyph glyph="○" />
                      {" 待连接"}
                    </>
                  )}
            </Text>
          </View>
        </View>
        <View class="gap-1.5">
          <KvRow label="Hub 主进程" value="mindcore-nshm（进程内直连）" />
          <KvRow label="并发访问" value="mindcore-mcp (stdio) / mindcore-cli" />
          <KvRow label="覆盖平台" value="macOS / Linux / Windows" />
        </View>
      </View>
      ) : null}

      {detailMode() ? (
      <View class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3">
        <Text class="text-(length:--text-label) font-semibold text-ink-dim">
          工具权限
        </Text>
        <View class="gap-1.5">
          {PERMISSION_ROWS.map((row) => (
            <View class="flex-row items-center justify-between rounded-(--radius-sm) bg-surface-raised px-2.5 py-1.5">
              <Text class="text-(length:--text-label) font-semibold text-ink">
                {row.name}
              </Text>
              <Text
                class={`text-(length:--text-label) font-semibold ${
                  row.isHubOnly ? "text-accent" : "text-positive"
                }`}
              >
                {row.glyph !== undefined ? (
                  <>
                    <DecorativeGlyph glyph={row.glyph} />
                    {" "}
                  </>
                ) : null}
                {row.grant}
              </Text>
            </View>
          ))}
        </View>
      </View>
      ) : null}

      <View class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3">
        <Text class="text-(length:--text-label) font-semibold text-ink-dim">
          {detailMode()
            ? `生效 Cognition 判断（${mind.cognitionCount} 条）`
            : `已记住的偏好与判断（${mind.cognitionCount} 条）`}
        </Text>
        {mind.cognitionNotes.length === 0 ? (
          <Text class="text-(length:--text-label) text-ink-faint">
            {detailMode() ? "当前暂无生效 Cognition 判断。" : "还没有记住的偏好。"}
          </Text>
        ) : (
          <View class="gap-1.5">
            {mind.cognitionNotes.map((note) => (
              <View class="rounded-(--radius-sm) bg-surface-raised px-2.5 py-2">
                <Text class="text-(length:--text-label) text-ink">{note}</Text>
              </View>
            ))}
          </View>
        )}
      </View>

      <View
        testID="mind-candidates"
        class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3"
      >
        <Text class="text-(length:--text-label) font-semibold text-ink-dim">
          {detailMode()
            ? `待归并候选队列（${pendingCount()} 条待归并）`
            : `新经验等你点头（${pendingCount()} 条待确认）`}
        </Text>
        {mind.candidates.length === 0 ? (
          <View class="rounded-(--radius-sm) bg-surface-raised px-2.5 py-2">
            <Text class="text-(length:--text-label) text-positive">
              {detailMode() ? "当前无待归并 capture 候选。" : "当前没有等你点头的新经验。"}
            </Text>
          </View>
        ) : (
          <View class="gap-2">
            {mind.candidates.map((cand) => {
              const badge = candidateBadgeClasses(cand.status);
              return (
                <View
                  testID={`cand-row-${cand.id}`}
                  class="gap-1.5 rounded-(--radius-sm) bg-surface-raised p-2.5"
                >
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="min-w-0 flex-1 text-(length:--text-label) font-semibold text-ink-dim">
                      {cand.principal}
                    </Text>
                    <View
                      class={`shrink-0 rounded-(--radius-full) border px-2 py-0.5 ${badge.wrap}`}
                    >
                      <Text
                        class={`text-(length:--text-label) font-semibold ${badge.text}`}
                      >
                        {candidateBadgeLabel(cand.status, detailMode())}
                      </Text>
                    </View>
                  </View>
                  <Text class="text-(length:--text-label) text-ink">
                    {stripMstarIntentBlock(cand.text)}
                  </Text>
                  {detailMode() ? (
                    <Text class="text-(length:--text-label) text-ink-faint">
                      {`${cand.source} · ${cand.kind}`}
                    </Text>
                  ) : null}
                  {cand.status === "pending" ? (
                    <View class="flex-row items-center gap-2 pt-0.5">
                      <Button
                        testID={`cand-promote-${cand.id}`}
                        onPress={() =>
                          props.onReviewCandidate(
                            mind.factoryId,
                            cand.id,
                            "promote",
                          )
                        }
                        class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-positive bg-surface px-2.5 py-1 ${focusRing}`}
                      >
                        <Text class="text-(length:--text-label) font-semibold text-positive">
                          {detailMode() ? "Hub 串行 promote" : "记住这条"}
                        </Text>
                      </Button>
                      <Button
                        testID={`cand-drop-${cand.id}`}
                        onPress={() =>
                          props.onReviewCandidate(
                            mind.factoryId,
                            cand.id,
                            "drop",
                          )
                        }
                        class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-danger bg-surface px-2.5 py-1 ${focusRing}`}
                      >
                        <Text class="text-(length:--text-label) font-semibold text-danger">
                          {detailMode() ? "drop 丢弃" : "暂不记录"}
                        </Text>
                      </Button>
                    </View>
                  ) : null}
                </View>
              );
            })}
          </View>
        )}
      </View>

      <View
        testID="mind-adopt-section"
        class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3"
      >
        <Text class="text-(length:--text-label) font-semibold text-ink-dim">
          同步用到其他项目
        </Text>
        <Text class="text-(length:--text-label) text-ink-faint">
          先预览其他项目已记住的经验，确认后再逐条采纳到当前项目。
        </Text>
        {(props.adoptSourceFactoryIds ?? []).length === 0 ? (
          <Text class="text-(length:--text-label) text-ink-faint">
            当前暂无其他可同步的项目。
          </Text>
        ) : (
          <View class="flex-row flex-wrap gap-2">
            {(props.adoptSourceFactoryIds ?? []).map((sourceId) => (
              <Button
                testID={`mind-adopt-source-${sourceId}`}
                onPress={() => props.onAdoptPreview?.(sourceId)}
                class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-2.5 py-1 ${focusRing}`}
              >
                <Text class="text-(length:--text-label) font-semibold text-ink">
                  预览 {sourceId} 的经验
                </Text>
              </Button>
            ))}
          </View>
        )}

        {props.adoptPreview != null ? (
          <View testID="mind-adopt-preview-list" class="gap-2 pt-1">
            <Text class="text-(length:--text-label) text-ink-faint">
              只读预览（共 {props.adoptPreview.records.length} 条），确认后才写入。
            </Text>
            {props.adoptPreview.records.map((record) => (
              <View
                testID={`mind-adopt-row-${record.id}`}
                class="gap-1.5 rounded-(--radius-sm) bg-surface-raised p-2.5"
              >
                <Text class="text-(length:--text-label) text-ink">{record.text}</Text>
                <Button
                  testID={`mind-adopt-item-${record.id}`}
                  onPress={() =>
                    props.onAdopt?.(
                      record.kind === "record"
                        ? { recordId: record.id }
                        : { entryId: record.id },
                    )
                  }
                  class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-accent bg-surface px-2.5 py-1 ${focusRing}`}
                >
                  <Text class="text-(length:--text-label) font-semibold text-accent">
                    采纳这条到当前项目
                  </Text>
                </Button>
              </View>
            ))}
          </View>
        ) : null}
      </View>
    </View>
  );

  const renderCollabBody = () => {
    const list = scopedExchanges();
    const filter = catFilter();
    const visibleList =
      filter === "全部"
        ? list
        : list.filter((record) => exchangeCategoryLabel(record.kind) === filter);
    return (
      <View class="gap-3">
        <View testID="collab-filter-bar" class="flex-row flex-wrap items-center gap-1.5">
          {EXCHANGE_FILTERS.map((label) => {
            const selected = filter === label;
            return (
              <Button
                testID={`collab-filter-${EXCHANGE_FILTER_SLUG[label]}`}
                accessibilityState={{ selected }}
                onPress={() => catFilter.set(label)}
                class={`min-h-8 items-center justify-center rounded-(--radius-full) border px-2.5 py-1 ${focusRing} ${
                  selected ? "border-accent bg-bubble" : "border-edge bg-surface"
                }`}
              >
                <Text
                  class={`text-(length:--text-label) font-semibold ${
                    selected ? "text-accent" : "text-ink-dim"
                  }`}
                >
                  {label}
                </Text>
              </Button>
            );
          })}
        </View>
        <View testID="exchange-list" class="gap-2">
          {visibleList.length === 0 ? (
            <View
              testID="exchange-empty"
              class="rounded-(--radius-md) border border-edge bg-surface px-3 py-4"
            >
              <Text class="text-(length:--text-label) text-ink-faint">
                当前分类下暂无往来记录
              </Text>
            </View>
          ) : (
            visibleList.map((record) => {
              const domId = safeDomId(record.id);
              const expanded = expandedExchangeIds()[record.id] === true;
              return (
                <View
                  testID={`exchange-row-${domId}`}
                  class="gap-2 rounded-(--radius-md) border border-edge bg-surface p-3"
                >
                  <View class="flex-row flex-wrap items-center justify-between gap-1.5">
                    <Text class="min-w-0 flex-1 text-(length:--text-label) font-semibold text-ink">
                      {`@${bareAlias(record.fromAlias) || record.fromActorId} `}
                      <DecorativeGlyph glyph="→" />
                      {` @${bareAlias(record.toAlias) || record.toActorId}`}
                    </Text>
                    <View class="shrink-0 rounded-(--radius-full) border border-edge bg-surface-raised px-2 py-0.5">
                      <Text
                        testID={`exchange-cat-${domId}`}
                        class="text-(length:--text-label) font-semibold text-ink-dim"
                      >
                        {exchangeCategoryLabel(record.kind)}
                      </Text>
                    </View>
                    <Text
                      testID={`exchange-time-${domId}`}
                      class="shrink-0 text-(length:--text-label) text-ink-faint"
                    >
                      {formatExchangeTime(record.occurredAtMs)}
                    </Text>
                  </View>
                  <Text style={{ numberOfLines: 1 }} class="text-(length:--text-copy) text-ink">
                    {record.summary}
                  </Text>
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-(length:--text-label) text-ink-faint">
                      {`${protocolLabel(record.protocol)} · 零 LLM 采集`}
                    </Text>
                    <Button
                      testID={`exchange-toggle-${domId}`}
                      accessibilityState={{ expanded }}
                      onPress={() =>
                        expandedExchangeIds.set({
                          ...expandedExchangeIds(),
                          [record.id]: !expanded,
                        })
                      }
                      class={`min-h-7 items-center justify-center rounded-(--radius-sm) border border-edge px-2 py-0.5 ${focusRing}`}
                    >
                      <Text class="text-(length:--text-label) font-semibold text-accent">
                        {expanded ? "收起原文" : "展开 <hc> 原文"}
                      </Text>
                    </Button>
                  </View>
                  {expanded ? (
                    <View
                      testID={`exchange-body-${domId}`}
                      class="rounded-(--radius-sm) bg-code-bg px-2.5 py-2"
                    >
                      <Text class="text-(length:--text-label) leading-[20px] text-ink-dim">
                        {exchangeEnvelopeBody(record)}
                      </Text>
                    </View>
                  ) : null}
                </View>
              );
            })
          )}
        </View>
      </View>
    );
  };

  const renderCollabFooter = () => {
    const target = followTarget();
    const peerActorId = target?.actorId;
    const actorList = props.actors ?? [];
    const peerIsOwner =
      peerActorId !== undefined &&
      tokenVariants(peerActorId).some((token) => contextTokens().has(token));
    const peerIsRoot =
      peerActorId !== undefined &&
      (actorList.length === 0 || subCanvasRootActorId(peerActorId, actorList) === peerActorId);
    const canJumpPeer =
      props.pair != null &&
      typeof props.onOpenActorSubCanvas === "function" &&
      peerActorId !== undefined &&
      !peerIsOwner &&
      peerIsRoot;
    return (
      <>
        {canJumpPeer ? (
          <Button
            testID="collab-open-peer"
            onPress={() => {
              if (peerActorId !== undefined) props.onOpenActorSubCanvas?.(peerActorId);
            }}
            class={`min-h-9 flex-1 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-3 py-1.5 ${focusRing}`}
          >
            <Text class="text-(length:--text-label) font-semibold text-ink">
              {`进入 @${target?.alias ?? ""} `}
              <DecorativeGlyph glyph="↗" />
            </Text>
          </Button>
        ) : (
          <Text class="min-w-0 flex-1 text-(length:--text-label) text-ink-faint">
            不跳离画布直接跟进
          </Text>
        )}
        <Button
          testID="collab-follow"
          disabled={target === null || routableMentionAlias(target?.alias) === "" || props.onMentionActor === undefined}
          onPress={() => {
            if (target !== null) props.onMentionActor?.(target.alias);
          }}
          class={`min-h-9 shrink-0 items-center justify-center rounded-(--radius-sm) bg-accent px-3 py-1.5 disabled:opacity-40 ${focusRing}`}
        >
          <Text class="text-(length:--text-label) font-semibold text-primary-ink">
            {target !== null ? `@${target.alias} 跟进` : "@对方 跟进"}
          </Text>
        </Button>
      </>
    );
  };

  return (
    <>
      {isVisible() ? (
        <View
          testID="node-inspector-drawer"
          role="dialog"
          accessibilityLabel="节点简报与心智检查抽屉"
          class="h-full w-full max-w-[440px] flex-col rounded-(--radius-md) border border-edge-strong bg-surface-raised"
        >
          <View class="gap-2 border-b border-edge bg-surface px-4 py-3">
            <View class="flex-row items-start justify-between gap-2">
              <View class="min-w-0 flex-1 gap-0.5">
                <Text
                  testID="inspector-title"
                  class="text-(length:--text-heading) font-semibold text-ink"
                >
                  {headerTitle()}
                </Text>
                <Text
                  testID="inspector-subtitle"
                  class="text-(length:--text-label) text-ink-faint"
                >
                  {headerSub()}
                </Text>
              </View>
              <Button
                testID="inspector-close"
                accessibilityLabel="关闭抽屉"
                onPress={props.onClose}
                class={`min-h-8 shrink-0 items-center justify-center rounded-(--radius-sm) border border-edge bg-surface-raised px-2.5 py-1 ${focusRing}`}
              >
                <DecorativeGlyph
                  glyph="✕"
                  class="text-(length:--text-label) text-ink-dim"
                />
              </Button>
            </View>

            {!isMemoryMode() && props.node !== null ? (
              <View
                role="tablist"
                accessibilityLabel="抽屉内容切换"
                class="flex-row items-center gap-1.5"
              >
                <Button
                  testID="inspector-tab-brief"
                  role="tab"
                  accessibilityState={{ selected: !showMind() && !showCollab() }}
                  onPress={() => selectTab("brief")}
                  class={`min-h-8 flex-1 items-center justify-center rounded-(--radius-sm) border px-2 py-1 ${focusRing} ${
                    !showMind() && !showCollab()
                      ? "border-accent bg-bubble"
                      : "border-edge bg-surface-raised"
                  }`}
                >
                  <Text
                    class={`text-(length:--text-label) font-semibold ${
                      !showMind() && !showCollab() ? "text-accent" : "text-ink-dim"
                    }`}
                  >
                    节点简报
                  </Text>
                </Button>
                <Button
                  testID="inspector-tab-collab"
                  role="tab"
                  accessibilityState={{ selected: showCollab() }}
                  onPress={() => selectTab("collab")}
                  class={`min-h-8 flex-1 items-center justify-center rounded-(--radius-sm) border px-2 py-1 ${focusRing} ${
                    showCollab()
                      ? "border-accent bg-bubble"
                      : "border-edge bg-surface-raised"
                  }`}
                >
                  <Text
                    class={`text-(length:--text-label) font-semibold ${
                      showCollab() ? "text-accent" : "text-ink-dim"
                    }`}
                  >
                    {`协作往来 (${scopedExchanges().length})`}
                  </Text>
                </Button>
                {props.mind !== null ? (
                  <Button
                    testID="inspector-tab-mind"
                    role="tab"
                    accessibilityState={{ selected: showMind() }}
                    onPress={() => selectTab("mind")}
                    class={`min-h-8 flex-1 items-center justify-center rounded-(--radius-sm) border px-2 py-1 ${focusRing} ${
                      showMind()
                        ? "border-accent bg-bubble"
                        : "border-edge bg-surface-raised"
                    }`}
                  >
                    <Text
                      class={`text-(length:--text-label) font-semibold ${
                        showMind() ? "text-accent" : "text-ink-dim"
                      }`}
                    >
                      偏好与经验
                    </Text>
                  </Button>
                ) : null}
              </View>
            ) : null}
          </View>

          {!isMemoryMode() && props.actionNotice != null && props.actionNotice.trim().length > 0 ? (
            <View
              testID="inspector-action-notice"
              class="border-b border-edge bg-bubble px-4 py-2"
            >
              <Text class="text-(length:--text-label) text-accent">
                {detailMode()
                  ? props.actionNotice
                  : stripMstarIntentBlock(props.actionNotice)
                      .replace(/Herdr/g, "终端")
                      .replace(/MStar View/g, "在线预览")
                      .replace(/Mindcore/g, "偏好库")}
              </Text>
            </View>
          ) : null}

          {!isMemoryMode() ? renderRefusalBanner() : null}

          {/* Scrollable drawer body: separate conditional trees reset scroll to top on tab switch. */}
          {props.memoryPanelProps !== undefined ? (
            <Scroll testID="inspector-scroll-memory" class="flex-1" contentClass="p-3 pb-6">
              <MemoryPanel
                {...props.memoryPanelProps}
                assistantName={assistantName()}
                inDrawer={true}
                detailMode={detailMode()}
                mindcoreLiveConnected={props.mind?.liveConnected}
                mcpBinaryAvailable={props.sceneMemory?.mcpBinaryAvailable}
                mcpCommandHint={props.sceneMemory?.mcpCommandHint}
              />
            </Scroll>
          ) : null}
          {!isMemoryMode() && showMind() && props.mind !== null ? (
            <Scroll testID="inspector-scroll-mind" class="flex-1" contentClass="p-3 pb-6">
              {renderMindBody(props.mind)}
            </Scroll>
          ) : null}
          {!isMemoryMode() && showCollab() ? (
            <Scroll testID="inspector-collab-scroll" class="flex-1" contentClass="p-3 pb-6">
              {renderCollabBody()}
            </Scroll>
          ) : null}
          {!isMemoryMode() && !showMind() && !showCollab() && props.node !== null ? (
            <Scroll testID="inspector-scroll-brief" class="flex-1" contentClass="p-3 pb-6">
              {renderBriefBody(props.node)}
            </Scroll>
          ) : null}

          {isMemoryMode() ? null : (
          <View class="gap-2 border-t border-edge bg-surface px-4 py-2.5">
            {showMind() && props.mind !== null ? (
              <View class="flex-row items-center gap-2">
                <Button
                  testID="mind-absorb-all"
                  disabled={pendingCount() === 0}
                  onPress={() => props.onAbsorbAll(props.mind!.factoryId)}
                  class={`min-h-9 flex-1 items-center justify-center rounded-(--radius-sm) bg-accent px-3 py-1.5 disabled:opacity-40 ${focusRing}`}
                >
                  <Text class="text-(length:--text-label) font-semibold text-primary-ink">
                    {detailMode()
                      ? `串行 absorb 全部 (${pendingCount()})`
                      : `全部记住（${pendingCount()}）`}
                  </Text>
                </Button>
              </View>
            ) : showCollab() ? (
              <View class="flex-row items-center gap-2">{renderCollabFooter()}</View>
            ) : null}
            <View class="flex-row items-center gap-2">
              <Button
                testID="inspector-footer-close"
                onPress={props.onClose}
                class={`min-h-9 flex-1 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-3 py-1.5 hover:bg-surface-hover ${focusRing}`}
              >
                <Text class="text-(length:--text-label) text-ink-dim">
                  退出简报 · Esc
                </Text>
              </Button>
              {!showMind() && !showCollab() && props.onMentionActor !== undefined && mentionAlias() !== "" ? (
                <Button
                  testID="brief-footer-mention"
                  onPress={() => props.onMentionActor?.(mentionAlias())}
                class={`min-h-9 shrink-0 items-center justify-center rounded-(--radius-sm) bg-accent px-3 py-1.5 ${focusRing}`}
              >
                <Text class="text-(length:--text-label) font-semibold text-primary-ink">
                  {`@${mentionAlias()} 发消息`}
                  </Text>
                </Button>
              ) : null}
            </View>
          </View>
          )}
        </View>
      ) : null}
    </>
  );
}
