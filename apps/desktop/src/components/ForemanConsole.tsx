import { Canvas, Scroll, Text, View, effect, keymap, signal, untracked, type Accessor } from "nsh";
import { Button, Input } from "nsh/base";
import type { Factory } from "../../../../packages/node/src/domain/factory.ts";
import type { FactoryId } from "../../../../packages/node/src/domain/ids.ts";
import type { WorkerSnapshot } from "../../../../packages/hub/src/bus.ts";
import type {
  ConversationEntry,
  ConversationSnapshot,
} from "../../../../packages/hub/src/foreman-conversation.ts";
import type { ForemanAlarm } from "../../../../packages/hub/src/foreman-alarms.ts";
import { redact } from "../../../../packages/hub/src/foreman-redact.ts";
import type {
  ExternalBrainModel,
  ExternalBrainModelCatalog,
  ExternalBrainModelPreference,
} from "../../../../packages/hub/src/external-brain-port.ts";
import type { HandoffHeaderRecord } from "../../../../packages/hub/src/handoff-header.ts";
import {
  buildForemanState,
  formatClockTime,
  frameActivity,
  type ConsoleActivityRow,
} from "../console-state";
import {
  createDefaultV3Ports,
  isFactoryMindConnected,
  readHcLabelSyncEnabled,
  type AdoptExternalActorInput,
  type CanonicalLeafRoleId,
  type AliasRouteResult,
  type CollabHubExtensions,
  type ConsoleViewId,
  type DynamicSurfaceContext,
  type LeafRoleOverride,
  type MindcoreAdoptPreview,
  type MindcoreNodeSnapshot,
  type RoleCardConfig,
  type RoleCardId,
  type SceneHubV08Extensions,
  type SendToAliasRequest,
  type UpsertActorIdentityInput,
  type V3UiPorts,
  type WorkTemplateSnapshot,
} from "../console-state-ports";
import {
  DEFAULT_ASSISTANT_NAME,
  aliasRouteOutcomeKind,
  buildChiefQuickReply,
  buildGateEventLines,
  createDefaultWorkTemplateSnapshot,
  formatDispatchReceipt,
  hydratePinnedCanvasSurfaces,
  l2FeedbackFromAcknowledgeResult,
  normalizeAssistantName,
  parseAliasMention,
  projectContextSegments,
  projectFactoryClusters,
  projectUnifiedL2Cards,
  type AliasMentionDirective,
  type CanvasNodeItem,
  type CanvasNodeRealDetails,
  type DispatchReceiptView,
  type FactoryClusterItem,
  type GateEventSource,
  type HydratedCanvasSurface,
  type L2DecisionCardItem,
  type L2DeliveryFeedback,
  type L2ResolvedRecord,
} from "../console-state-v3";
import {
  HC_LABEL_SYNC_UNAVAILABLE_NOTICE,
  attentionLocateLabel,
  bossMachineLabel,
  bossRoleLabel,
  bossStatusLabel,
  navTabLabel,
  stripMstarIntentBlock,
} from "../console-state-copy";
import {
  PET_CUE_LABELS,
  actorTakeoverKeys,
  aliasCandidatesFromScene,
  formatSceneElapsed,
  hydrateMindsFromScene,
  petCueFromSceneEvent,
  projectSceneIr,
  routableMentionAlias,
  sceneAttentionSummary,
} from "../console-state-scene";
import type {
  PetCue,
  FactorySceneIR,
  SceneActorIR,
  SceneEventIR,
  SceneDecisionIR,
  SceneExchangePairIR,
  SceneMemoryIR,
  SceneRefusalNoticeIR,
  SceneRepoRefIR,
  SceneHarnessSummaryIR,
} from "./scene-ir-contract";
import {
  SceneRendererSurface,
  subCanvasRootActorId,
  type SceneRenderActions,
  type SceneRendererId,
} from "./SceneRenderer";
import type { SafeOpenUIAction } from "../openui/actions";
import type { LiveRefDataSource } from "../openui/live-ref";
import {
  parseOpenUIReply,
  type OpenUIParseOutcome,
} from "../openui/parser";
import type {
  OpenUIActionMeta,
  OpenUISurfaceItem,
} from "../openui/OpenUISurfaceRenderer";
import {
  createForemanState,
  factoryById,
  selectFactory,
  type ForemanState,
} from "../foreman-presentation";
import type { LoginState } from "../login";
import type { HubUpdaterProps } from "../readiness";
import type { SingleProcessHub } from "../single-process-hub";
import {
  modelDrawerState,
  type CatalogTier,
  type ModelDrawerViewState,
} from "../model-catalog";
import type { AgentsHubEngineClient } from "../agents-hub-engine";
import { AGENT_CATALOG } from "../agents-hub-catalog";
import { ContextHandoffModal } from "./ContextHandoffModal";
import { DynamicSurfaceSlot } from "./DynamicSurfaceSlot";
import { EngineSwitcher } from "./EngineSwitcher";
import {
  HubAssistantPanel,
  formatMentionDraft,
  type HubAssistantL1Item,
  type HubAssistantUserItem,
  type HubTimelineItem,
  type RouteFeedback,
} from "./HubAssistantPanel";
import { HubSettingsView } from "./HubSettingsView";
import { ListFallbackView } from "./ListFallbackView";
import {
  MemoryPanel,
  syncKeptMemoryItem,
  type MemoryPanelItem,
  type MemoryPanelProps,
  type MemoryPanelScope,
} from "./MemoryPanel";
import { ModelDrawer } from "./ModelDrawer";
import {
  NodeInspectorDrawer,
  refusalLayer1Copy,
  type ExternalTerminalTailView,
  type NodeInspectorDrawerTab,
} from "./NodeInspectorDrawer";
import { DecorativeGlyph } from "./ui-primitives";
import { RepoMountPanel } from "./RepoMountPanel";
import { DEFAULT_PET_SKIN_RENDERER, DEFAULT_PET_THEMES } from "./pet-skin";
import { WorkbenchRail } from "./WorkbenchRail";
import { WorkTemplatesView } from "./WorkTemplatesView";

/**
 * ForemanConsole props:
 * Preserves all V1 shell bindings and adds optional Track V3 seams for
 * backend UI ports, unified assistant/pet naming, and Pet overlay jump signals.
 */
export interface ForemanConsoleProps {
  readonly hub: SingleProcessHub | null;
  readonly engineName: string;
  readonly modelSummary: string;
  readonly onRetryHub?: () => void;
  readonly consoleShortcutState?: Accessor<"pending" | "registered" | "unavailable">;
  readonly petShortcutState?: Accessor<"pending" | "registered" | "unavailable">;
  readonly onRetryConsoleShortcut?: () => void;
  readonly onRetryPetShortcut?: () => void;
  readonly catalogTier: CatalogTier;
  readonly modelSelection: ExternalBrainModelPreference | null;
  readonly onSelectModel: (pref: ExternalBrainModelPreference | null) => void;
  readonly login: Accessor<LoginState>;
  readonly onToggleLogin: () => void;
  readonly updater: HubUpdaterProps;
  readonly onChangeEngine: () => void;
  readonly onMeasureContent?: (height: number) => void;
  readonly engineAlert?: string | null;
  readonly engineDispatchNotice?: string | null;
  readonly engineSwitcherOpen?: Accessor<boolean>;
  readonly onOpenEngineSwitcher?: () => void;
  readonly onCancelEngineSwitcher?: () => void;
  readonly onApplyEngine?: (entry: string) => void;
  readonly engineSwitcherClient?: AgentsHubEngineClient;
  readonly ports?: V3UiPorts;
  readonly dataDir?: string | null;
  readonly assistantName?: string;
  readonly onRenameAssistant?: (nextName: string) => void;
  readonly petJumpSeq?: Accessor<number>;
  readonly detailModeDefault?: boolean;
  readonly refusalNotice?: SceneRefusalNoticeIR | null;
  readonly sceneRendererId?: SceneRendererId;
  readonly petVisible?: Accessor<boolean>;
  readonly onTogglePet?: () => void;
}

interface SceneHubExtensions extends CollabHubExtensions, SceneHubV08Extensions {
  getSceneSnapshot?: () => Promise<FactorySceneIR>;
  subscribeSceneEvents?: (listener: (event: SceneEventIR) => void) => () => void;
  setTakingOver?: (
    actorId: string,
    takingOver: boolean,
  ) => Promise<{ readonly ok: boolean }>;
  getHcTerminalDetail?: (
    address: string,
  ) => Promise<{ readonly ok: boolean; readonly value?: { readonly created_ms?: number | null } }>;
  getLatestRefusal?: () => SceneRefusalNoticeIR | null;
  clearLatestRefusal?: () => void;
  steerActor?: (
    actorId: string,
    prompt: string,
  ) => Promise<{ readonly ok: boolean; readonly code?: string; readonly value?: { readonly sent?: boolean } }>;
}

const MAX_DETAIL_WORKERS_PER_LOAD = 24;

function worktreeHandleFromLabels(labels: Readonly<Record<string, string>>): string | null {
  const explicit = labels.worktree_handle ?? labels.worktreeHandle;
  if (explicit !== undefined && explicit.trim() !== "") return explicit.trim();
  const worktree = labels.worktree;
  return worktree !== undefined && worktree.startsWith("wt_") ? worktree : null;
}

function parseWorktreeFiles(statusText: string): readonly string[] {
  const files: string[] = [];
  for (const rawLine of statusText.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (line.trim() === "") continue;
    let path = /^.{1,2}\s+\S/.test(line) ? line.slice(3).trim() : line.trim();
    const renameAt = path.indexOf(" -> ");
    if (renameAt >= 0) path = path.slice(renameAt + 4);
    if (path !== "") files.push(path);
    if (files.length >= 50) break;
  }
  return files;
}

function engineAlertDisplayText(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower.includes("missing") || lower.includes("not_installed") || raw.includes("未安装")) {
    return "当前工作方式未安装或找不到程序，请在偏好设置中重新扫描或重新选择。";
  }
  if (lower.includes("untrusted") || raw.includes("未通过信任")) {
    return "当前工作方式未通过信任校验，请在偏好设置中完成信任后重新扫描。";
  }
  if (lower.includes("auth_unavailable") || lower.includes("unauthorized") || raw.includes("登录失效") || raw.includes("凭证")) {
    return "当前工作方式的登录状态已失效，请在偏好设置中重新登录或重新选择。";
  }
  return "当前工作方式暂时不可用，请在偏好设置中重新扫描检测或重新选择。";
}

const NARROW_BREAKPOINT = 900;
const MAX_GATE_EVENTS = 50;
const FOCUS_RING = "focus-visible:ring-2 focus-visible:ring-focus";
const CHIEF_TURN_FACTORY_ID = "hub";
const CHIEF_INTENT_ONLY_FALLBACK = "已收到，正在安排……";
const REFUSAL_RETRY_FAILED_COPY = "重试未完成，请稍后重试。";

function isSceneRefusalNotice(value: unknown): value is SceneRefusalNoticeIR {
  return (
    value !== null &&
    typeof value === "object" &&
    "code" in value &&
    typeof value.code === "string" &&
    "retryable" in value &&
    typeof value.retryable === "boolean"
  );
}

export function buildConsoleIdentityUpsertRequest(
  input: {
    readonly actorId: string;
    readonly alias: string;
    readonly duty: string;
    readonly factoryId?: string;
  },
  address?: string,
): UpsertActorIdentityInput {
  return {
    actorId: input.actorId,
    ...(address ? { address } : {}),
    alias: input.alias,
    duty: input.duty,
    factoryId: input.factoryId !== undefined && input.factoryId.trim() !== "" ? input.factoryId : "",
  };
}

export function buildConsoleAdoptExternalRequest(input: {
  readonly address: string;
  readonly alias?: string;
  readonly duty?: string;
  readonly factoryId?: string;
}): AdoptExternalActorInput {
  return {
    address: input.address,
    ...(input.alias !== undefined ? { alias: input.alias } : {}),
    ...(input.duty !== undefined ? { duty: input.duty } : {}),
    factoryId: input.factoryId !== undefined && input.factoryId.trim() !== "" ? input.factoryId : "",
  };
}

export function projectOrchestratorCounts(actors: readonly SceneActorIR[]): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const actor of actors) {
    if (actor.factoryId === undefined) continue;
    if (actor.kind !== "managed_orche" && actor.role !== "orche") continue;
    counts[actor.factoryId] = (counts[actor.factoryId] ?? 0) + 1;
  }
  return counts;
}

export interface SceneSnapshotRefreshGuardOptions {
  readonly applySnapshot: (snapshot: FactorySceneIR) => void;
  readonly isStale?: () => boolean;
  readonly debounceMs?: number;
}

export interface SceneSnapshotRefreshGuard {
  refreshNow(
    fetcher: () => Promise<FactorySceneIR>,
    stale?: () => boolean,
  ): Promise<boolean>;
  scheduleRefresh(
    fetcher: () => Promise<FactorySceneIR>,
    stale?: () => boolean,
  ): void;
  cancelPending(): void;
  dispose(): void;
}

/** Debounce/coalesce scene-event refreshes and drop responses older than the last applied sequence (I-000422). */
export function createSceneSnapshotRefreshGuard(
  options: SceneSnapshotRefreshGuardOptions,
): SceneSnapshotRefreshGuard {
  const debounceMs = options.debounceMs ?? 80;
  let requestSeq = 0;
  let appliedSeq = 0;
  let inFlightCount = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let trailingFetcher: (() => Promise<FactorySceneIR>) | null = null;
  let trailingStale: (() => boolean) | undefined;
  let disposed = false;

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const startFetch = async (
    fetcher: () => Promise<FactorySceneIR>,
    stale?: () => boolean,
  ): Promise<boolean> => {
    const seq = ++requestSeq;
    inFlightCount += 1;
    try {
      const snapshot = await fetcher();
      if (
        disposed ||
        options.isStale?.() === true ||
        stale?.() === true ||
        snapshot === null ||
        seq <= appliedSeq
      ) {
        return false;
      }
      appliedSeq = seq;
      options.applySnapshot(snapshot);
      return true;
    } catch {
      return false;
    } finally {
      inFlightCount -= 1;
      if (inFlightCount === 0 && trailingFetcher !== null && !disposed) {
        const nextFetcher = trailingFetcher;
        const nextStale = trailingStale;
        trailingFetcher = null;
        trailingStale = undefined;
        void startFetch(nextFetcher, nextStale);
      }
    }
  };

  return {
    refreshNow(fetcher, stale) {
      clearTimer();
      trailingFetcher = null;
      trailingStale = undefined;
      return startFetch(fetcher, stale);
    },
    scheduleRefresh(fetcher, stale) {
      if (disposed) return;
      trailingFetcher = fetcher;
      trailingStale = stale;
      if (inFlightCount > 0 || timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        if (disposed || inFlightCount > 0) return;
        const nextFetcher = trailingFetcher;
        const nextStale = trailingStale;
        trailingFetcher = null;
        trailingStale = undefined;
        if (nextFetcher !== null) void startFetch(nextFetcher, nextStale);
      }, debounceMs);
    },
    cancelPending() {
      clearTimer();
      trailingFetcher = null;
      trailingStale = undefined;
      appliedSeq = ++requestSeq;
    },
    dispose() {
      disposed = true;
      clearTimer();
      trailingFetcher = null;
      trailingStale = undefined;
    },
  };
}

export type ExternalTerminalTailReadResult = {
  readonly status: Exclude<ExternalTerminalTailView["status"], "loading">;
  readonly text: string;
};

export function sanitizeTerminalTailText(
  raw: string,
  maxLines = 40,
  maxChars = 4000,
): string {
  const plain = raw
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "");
  const lines = redact(plain)
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "")
    .slice(-Math.max(1, maxLines))
    .map((line) => (line.length > 400 ? `${line.slice(0, 397)}...` : line));
  const joined = lines.join("\n");
  return joined.length > maxChars ? joined.slice(joined.length - maxChars) : joined;
}

export async function readExternalTerminalTail(
  hub: SingleProcessHub | null,
  address: string,
  factoryId?: string,
  maxLines = 40,
): Promise<ExternalTerminalTailReadResult> {
  const cleanAddress = address.trim();
  if (hub === null || cleanAddress === "") return { status: "unavailable", text: "" };
  const ext = hub as unknown as SceneHubExtensions;
  try {
    if (typeof ext.readActorTail === "function") {
      const res = await ext.readActorTail.call(hub, { address: cleanAddress, lines: maxLines });
      if (!res.ok || typeof res.value?.text !== "string") return { status: "error", text: "" };
      const text = sanitizeTerminalTailText(res.value.text, maxLines);
      return text === "" ? { status: "empty", text: "" } : { status: "ready", text };
    }
    const factoryExec = hub.factoryExec;
    if (factoryExec != null && typeof factoryExec.readHcTerminalTail === "function") {
      const res = await factoryExec.readHcTerminalTail.call(factoryExec, { address: cleanAddress, lines: maxLines });
      if (!res.ok || typeof res.value?.text !== "string") return { status: "error", text: "" };
      const text = sanitizeTerminalTailText(res.value.text, maxLines);
      return text === "" ? { status: "empty", text: "" } : { status: "ready", text };
    }
    if (typeof hub.readWorker === "function") {
      const res = await hub.readWorker({ address: cleanAddress, expectedFactoryId: factoryId ?? "", lines: maxLines });
      if (!res.ok || typeof res.value?.text !== "string") return { status: "error", text: "" };
      const text = sanitizeTerminalTailText(res.value.text, maxLines);
      return text === "" ? { status: "empty", text: "" } : { status: "ready", text };
    }
    return { status: "unavailable", text: "" };
  } catch {
    return { status: "error", text: "" };
  }
}

export function selectPrDirectUrl(prRef: string, previewUrl?: string): string | null {
  const ref = prRef.trim();
  if (ref.startsWith("http://") || ref.startsWith("https://")) return ref;
  const preview = (previewUrl ?? "").trim();
  if (preview.startsWith("http://") || preview.startsWith("https://")) return preview;
  return null;
}

export function selectL2OptionState(
  selections: Readonly<Record<string, string | null>>,
  delivery: Readonly<Record<string, L2DeliveryFeedback>>,
  cardId: string,
  optionId: string,
): {
  readonly selections: Record<string, string | null>;
  readonly delivery: Record<string, L2DeliveryFeedback>;
} {
  const nextDelivery = { ...delivery };
  delete nextDelivery[cardId];
  return { selections: { ...selections, [cardId]: optionId }, delivery: nextDelivery };
}

export function mergeL2DeliveryFeedback(
  delivery: Readonly<Record<string, L2DeliveryFeedback>>,
  cardId: string,
  feedback: L2DeliveryFeedback | null,
): Record<string, L2DeliveryFeedback> {
  const nextDelivery = { ...delivery };
  if (feedback !== null) nextDelivery[cardId] = feedback;
  else delete nextDelivery[cardId];
  return nextDelivery;
}

export async function runL2ConfirmationAttempt(input: {
  readonly card: L2DecisionCardItem;
  readonly optionOverride?: string;
  readonly selection?: string | null;
  readonly recordDecision: V3UiPorts["mstarView"]["recordDecision"];
  readonly hub: Parameters<typeof executeL2Confirmation>[0];
  readonly onRecordedMessage?: (message: string) => void;
  readonly isStale?: () => boolean;
}): Promise<{
  readonly chosen: string;
  readonly deliveryRetryOnly: boolean;
  readonly outcome: L2ConfirmationOutcome;
  readonly synced: boolean;
  readonly syncNote: string | null;
  readonly deliveryFeedback: L2DeliveryFeedback | null;
  readonly persistedStale: boolean;
} | null> {
  const { card, hub } = input;
  const chosen =
    input.optionOverride ??
    input.selection ??
    card.deliveryFeedback?.optionId ??
    card.selectedOptionId ??
    null;
  if (chosen === null) return null;
  if (card.resolvedOptionId !== null && card.deliveryFeedback?.retryable !== true) return null;
  if (input.isStale?.() === true) return null;

  const deliveryRetryOnly = card.resolvedOptionId !== null;
  let synced = false;
  let syncNote: string | null = null;
  let persistedStale = false;
  // Single authoritative write path: when hub.acknowledgeDecision is available for non-alarm
  // cards, skip pre-calling input.recordDecision so bridge.decide fires at most once.
  const usesSingleHubAckPath =
    card.source !== "alarm" && typeof hub.acknowledgeDecision === "function";
  if (!deliveryRetryOnly && card.factoryId !== "global" && !usesSingleHubAckPath) {
    try {
      const recorded = await input.recordDecision({
        factoryId: card.factoryId,
        nodeId: card.nodeId,
        decisionId: card.id,
        optionId: chosen,
        humanConfirmed: true,
        source: "owner_click",
        ...(card.bundle !== undefined ? { bundle: card.bundle } : {}),
        ...(card.decisionKey !== undefined ? { key: card.decisionKey } : {}),
        ...(card.revision !== undefined ? { revision: card.revision } : {}),
        action: chosen,
      });
      synced = recorded.ok && recorded.connected && recorded.persisted === true;
      syncNote = recorded.message || null;
      if (input.isStale?.() === true) {
        if (recorded.persisted !== true) return null;
        // bridge.decide cannot be rolled back once persisted; ack the persisted option so stores converge.
        persistedStale = true;
      } else if (recorded.message) {
        input.onRecordedMessage?.(recorded.message);
      }
    } catch {
      if (input.isStale?.() === true) return null;
      // Keep acknowledgement flowing even if optional V2 port throws.
    }
  }

  if (!persistedStale && input.isStale?.() === true) return null;
  const outcome = await executeL2Confirmation(hub, {
    decisionId: card.id,
    optionId: chosen,
    source: card.source,
    targetAlias: card.targetAlias,
    targetActorId: card.targetActorId,
    alarmOnly: card.source === "alarm",
  });
  if (!persistedStale && input.isStale?.() === true) return null;

  if (usesSingleHubAckPath) {
    synced =
      outcome.acknowledged &&
      outcome.feedback?.warning === undefined &&
      (card.bundle !== undefined || card.source === "mstar_view");
    syncNote = outcome.feedback?.warning ?? null;
  }

  return {
    chosen,
    deliveryRetryOnly,
    outcome,
    synced,
    syncNote,
    deliveryFeedback: outcome.feedback,
    persistedStale,
  };
}

export interface L2ConfirmationOutcome {
  readonly acknowledged: boolean;
  readonly feedback: L2DeliveryFeedback | null;
}

/**
 * Executes L2 owner confirmation against hub: scene decisions use optional
 * `acknowledgeDecision` (three-state honest feedback); alarm-only cards use
 * `acknowledgeAlarm`. Missing capability or failures never report fake success.
 */
export async function executeL2Confirmation(
  hub: {
    readonly acknowledgeAlarm: (alarmId: string) => boolean | Promise<boolean>;
    readonly acknowledgeDecision?: SceneHubV08Extensions["acknowledgeDecision"];
  },
  input: {
    readonly decisionId: string;
    readonly optionId: string;
    readonly source?: "outbox" | "alarm" | "mstar_view";
    readonly targetAlias?: string;
    readonly targetActorId?: string;
    readonly alarmOnly: boolean;
  },
): Promise<L2ConfirmationOutcome> {
  const failed = (): L2ConfirmationOutcome => ({
    acknowledged: false,
    feedback: {
      state: "failed",
      text: "发送失败可重试",
      retryable: true,
      optionId: input.optionId,
    },
  });
  const runAlarmFallback = async (): Promise<L2ConfirmationOutcome> => {
    try {
      const ok = await hub.acknowledgeAlarm(input.decisionId);
      return ok === true ? { acknowledged: true, feedback: null } : failed();
    } catch {
      return failed();
    }
  };
  if (input.alarmOnly) return runAlarmFallback();

  const ackDecision = hub.acknowledgeDecision;
  if (typeof ackDecision !== "function") return runAlarmFallback();
  try {
    const result = await ackDecision.call(hub, {
      decisionId: input.decisionId,
      optionId: input.optionId,
      source: input.source ?? "outbox",
      ...(input.targetActorId !== undefined && input.targetActorId !== "" ? { targetActorId: input.targetActorId } : {}),
    });
    const feedback = l2FeedbackFromAcknowledgeResult(result, input.optionId, input.targetAlias);
    return { acknowledged: feedback.state !== "failed", feedback };
  } catch {
    return failed();
  }
}

function readHubRefusalNotice(hub: SingleProcessHub | null): SceneRefusalNoticeIR | null {
  if (hub === null) return null;
  const getLatestRefusal = (hub as unknown as SceneHubExtensions).getLatestRefusal;
  if (typeof getLatestRefusal !== "function") return null;
  const value = getLatestRefusal.call(hub);
  return isSceneRefusalNotice(value) ? value : null;
}

const QUICK_CHIPS = [
  "汇报当前产线状态",
  "列出待拍板事项",
] as const;

function refusalText(code: string, detailMode: boolean): string {
  switch (code) {
    case "busy":
      return "项目正在处理上一条消息，请稍后再试";
    case "unmeasurable":
      return "内容无法读取，请重新输入";
    case "over-bound":
      return "内容超出长度限制，请精简后再试";
    case "unavailable":
      return "会话暂不可用，请稍后再试";
    case "latched":
      return "会话已锁定，请先处理告警";
    case "hub-stopping":
      return "正在停止当前任务，请稍后再试";
    default:
      return detailMode ? `暂时无法发送（${code}），请稍后再试` : "暂时无法发送，请稍后再试";
  }
}

function appendGateEvent(
  current: readonly GateEventSource[],
  event: GateEventSource,
): readonly GateEventSource[] {
  const next = [...current, event];
  return next.length > MAX_GATE_EVENTS ? next.slice(next.length - MAX_GATE_EVENTS) : next;
}

function safeClockTime(iso: string): string {
  const parsed = Date.parse(iso);
  return formatClockTime(Number.isNaN(parsed) ? Date.now() : parsed);
}

function httpPreviewUrlFromLabels(labels: Readonly<Record<string, string>>): string | undefined {
  const candidate = labels.preview_url ?? labels.previewUrl ?? labels.url;
  if (!candidate) return undefined;
  try {
    const protocol = new URL(candidate).protocol;
    return protocol === "http:" || protocol === "https:" ? candidate : undefined;
  } catch {
    return undefined;
  }
}

export function ForemanConsole(props: ForemanConsoleProps) {
  const factories = signal<readonly Factory[]>([]);
  const conversations = signal<Readonly<Record<string, ConversationSnapshot>>>({});
  const alarms = signal<readonly ForemanAlarm[]>([]);
  const activityRows = signal<Readonly<Record<string, readonly ConsoleActivityRow[]>>>({});
  const workersByFactory = signal<Readonly<Record<string, readonly WorkerSnapshot[]>>>({});
  const repoLabelsByFactory = signal<Readonly<Record<string, string>>>({});
  const mindsByFactory = signal<Readonly<Record<string, MindcoreNodeSnapshot>>>({});
  const workerDetailsByAddress = signal<Readonly<Record<string, CanvasNodeRealDetails>>>({});
  const hcMachines = signal<readonly { readonly name: string; readonly state: string }[]>([]);
  const hcTerminals = signal<
    readonly {
      readonly address: string;
      readonly name: string | null;
      readonly state: string | null;
      readonly where: string | null;
    }[]
  >([]);
  const herdrTemplates = signal<readonly { readonly name: string; readonly content: string }[]>([]);
  const takingOverByActorId = signal<Readonly<Record<string, boolean>>>({});
  const pendingHandbackConfirm = signal<
    readonly { readonly actorId: string; readonly keys: readonly string[] }[]
  >([]);
  const petCue = signal<PetCue>({ kind: "idle", label: PET_CUE_LABELS.idle });
  const adoptPreviewState = signal<MindcoreAdoptPreview | null>(null);
  const settingsNotice = signal<string | null>(null);
  const workingIds = signal<ReadonlySet<string>>(new Set());
  const streamingText = signal<Readonly<Record<string, string>>>({});
  const chiefMessages = signal<readonly ConversationEntry[]>([]);
  const chiefTurnInFlight = signal(false);
  const foreman = signal<ForemanState>(createForemanState([]));

  const gateSources = signal<readonly GateEventSource[]>([]);
  const localMessages = signal<readonly HubAssistantUserItem[]>([]);
  const l2Selections = signal<Readonly<Record<string, string | null>>>({});
  const l2Resolved = signal<Readonly<Record<string, L2ResolvedRecord>>>({});
  const l2Delivery = signal<Readonly<Record<string, L2DeliveryFeedback>>>({});
  // Per-card monotonic token: bumped on re-selection and on each new attempt start.
  const l2AttemptRevisions = new Map<string, number>();
  // Serializes same-card View write + ack so overlapping attempts cannot settle out of order.
  const l2InFlightAttempts = new Set<string>();
  let l2AttemptRevisionSeq = 0;
  const bumpL2AttemptRevision = (cardId: string): number => {
    l2AttemptRevisionSeq += 1;
    l2AttemptRevisions.set(cardId, l2AttemptRevisionSeq);
    return l2AttemptRevisionSeq;
  };
  const sceneDecisionArchive = new Map<string, SceneDecisionIR>();
  const dispatchReceipt = signal<DispatchReceiptView | null>(null);
  const highlightedL2Id = signal<string | null>(null);
  const highlightSeq = signal(0);
  const pinnedSurfaces = signal<readonly OpenUISurfaceItem[]>([]);
  const dismissedSurfaceIds = signal<readonly string[]>([]);
  const openuiDecisionSelections = signal<Readonly<Record<string, string | null>>>({});

  const OPENUI_PARSE_CACHE_MAX = 100;
  const openuiParseCache = new Map<string, OpenUIParseOutcome>();
  const parseAssistantTransientCached = (input: {
    readonly text: string;
    readonly surfaceId: string;
    readonly streaming: boolean;
  }): HydratedCanvasSurface | null => {
    if (typeof input.text !== "string" || input.text.trim().length === 0) return null;
    const cacheKey = `${input.surfaceId}\0assistant\0${input.text}\0${input.streaming}`;
    let parsed = openuiParseCache.get(cacheKey);
    if (parsed === undefined) {
      parsed = parseOpenUIReply({
        text: input.text,
        source: "assistant",
        surfaceId: input.surfaceId,
        streaming: input.streaming,
      });
      if (openuiParseCache.size >= OPENUI_PARSE_CACHE_MAX) {
        const oldestKey = openuiParseCache.keys().next().value;
        if (oldestKey !== undefined) openuiParseCache.delete(oldestKey);
      }
      openuiParseCache.set(cacheKey, parsed);
    }
    if (parsed.kind !== "board" && parsed.kind !== "fallback") {
      return null;
    }
    return {
      surfaceId: input.surfaceId,
      outcome: parsed,
      pinned: false,
      streaming: input.streaming,
    };
  };

  const localAssistantName = signal(DEFAULT_ASSISTANT_NAME);
  const activeView = signal<ConsoleViewId>("canvas");
  const petPopoverOpen = signal(false);
  const projectScope = signal<string>("all");
  const projectMenuOpen = signal(false);
  const subCanvasActorId = signal<string | null>(null);
  const memoryScope = signal<string>("all");
  const detailMode = signal(props.detailModeDefault ?? false);
  const sceneSnapshot = signal<FactorySceneIR | null>(null);
  const hubSceneEvents = signal<readonly SceneEventIR[]>([]);
  const localSceneEvents = signal<readonly SceneEventIR[]>([]);
  const focusComposerSeq = signal(0);
  const hubOpen = signal(true);
  const containerWidth = signal(0);

  const drawerMode = signal<"node" | "memory" | null>(null);
  const inspectorMode = signal<"brief" | "mind">("brief");
  const drawerTab = signal<NodeInspectorDrawerTab>("brief");
  const selectedExchangePair = signal<SceneExchangePairIR | null>(null);
  const drawerContextActorId = signal<string | null>(null);
  const selectedNodeId = signal<string | null>(null);
  const externalInspectedNode = signal<CanvasNodeItem | null>(null);
  const externalTerminalTail = signal<ExternalTerminalTailView | null>(null);
  const selectedMindFactoryId = signal<string | null>(null);
  const inspectorActionNotice = signal<string | null>(null);
  const routeNotice = signal<RouteFeedback | null>(null);
  const hcLabelSyncEnabled = signal(true);
  const consoleFocusAttention = signal(false);
  const collabFlowEnabled = signal(true);
  const reduceMotionEnabled = signal(false);

  const contextModalOpen = signal(false);
  const hubDraft = signal("");
  const composerStatus = signal<string | null>(null);
  const lastDispatchAttempt = signal<{
    readonly text: string;
    readonly targetFactoryId: string | null;
  } | null>(null);
  const dismissedStageRefusal = signal<SceneRefusalNoticeIR | null>(null);
  const clearedStageRefusal = signal<SceneRefusalNoticeIR | null>(null);
  const stageRefusalRetrying = signal(false);
  const stageRefusalRetryError = signal<{
    readonly notice: SceneRefusalNoticeIR;
    readonly message: string;
  } | null>(null);

  const templateSnapshot = signal<WorkTemplateSnapshot>(createDefaultWorkTemplateSnapshot());
  const savedTemplateSnapshot = signal<WorkTemplateSnapshot | null>(null);
  const templateSaveNotice = signal<string | null>(null);

  const creating = signal(false);
  const newName = signal("");
  const createFailed = signal(false);
  const hubReady = signal(false);
  const hubFailed = signal(false);
  const modelOpen = signal(false);
  const drawerView = signal<ModelDrawerViewState>(
    modelDrawerState({
      tier: props.catalogTier,
      catalog: null,
      selected: props.modelSelection,
      sessionOpen: false,
      advertised: [],
      current: null,
      loading: props.catalogTier === "catalog",
    }),
  );

  const defaultPorts = signal<V3UiPorts>(
    createDefaultV3Ports({
      hub: props.hub,
      dataDir: props.dataDir ?? null,
      initialTemplates: createDefaultWorkTemplateSnapshot(),
    }),
  );

  let disposed = false;
  const isDisposed = () => disposed;

  let modelLoadSeq = 0;
  let tailRequestSeq = 0;
  let localMsgSeq = 0;
  let localSceneEventSeq = 0;
  let routeNoticeSeq = 0;
  let lastPetJumpSeq = untracked(() => props.petJumpSeq?.() ?? 0);

  const assistantName = () =>
    normalizeAssistantName(props.assistantName ?? localAssistantName()) ?? DEFAULT_ASSISTANT_NAME;

  const petVisible = (): boolean => props.petVisible?.() ?? true;

  const isNarrow = () => containerWidth() > 0 && containerWidth() < NARROW_BREAKPOINT;

  const activePorts = (): V3UiPorts => props.ports ?? defaultPorts();

  const renameAssistant = (nextName: string): void => {
    const normalized = normalizeAssistantName(nextName);
    if (normalized === null) return;
    localAssistantName.set(normalized);
    props.onRenameAssistant?.(normalized);
  };

  const rebuild = (nextWorking?: ReadonlySet<string>): void => {
    untracked(() => {
      const built = buildForemanState({
        factories: factories(),
        conversations: conversations(),
        alarms: alarms(),
        workingFactoryIds: nextWorking ?? workingIds(),
        activity: activityRows(),
      });
      const prev = foreman();
      const keepSelection =
        prev.selectedFactoryId !== null &&
        built.factories.some((factory) => factory.factoryId === prev.selectedFactoryId);
      foreman.set({
        ...built,
        sessions: prev.sessions,
        selectedFactoryId: keepSelection ? prev.selectedFactoryId : built.selectedFactoryId,
      });
    });
  };

  const snapshotRefreshGuard = createSceneSnapshotRefreshGuard({
    applySnapshot: (snapshot) => {
      untracked(() => {
        sceneSnapshot.set(snapshot);
        for (const decision of snapshot.decisions) sceneDecisionArchive.set(decision.id, decision);
        if (snapshot.hcLabelSyncEnabled !== undefined) {
          hcLabelSyncEnabled.set(snapshot.hcLabelSyncEnabled);
        }
        if (snapshot.memories.length > 0) {
          mindsByFactory.set(hydrateMindsFromScene(snapshot.memories, mindsByFactory()));
        }
        reconcilePendingHandbacks(snapshot);
      });
    },
    isStale: () => disposed,
  });

  effect(() => () => {
    disposed = true;
    snapshotRefreshGuard.dispose();
  });

  const refreshSceneSnapshot = async (hub: SingleProcessHub, stale: () => boolean): Promise<boolean> => {
    const getSceneSnapshot = (hub as unknown as SceneHubExtensions).getSceneSnapshot;
    if (typeof getSceneSnapshot !== "function") return false;
    return snapshotRefreshGuard.refreshNow(
      () => getSceneSnapshot.call(hub),
      () => stale() || props.hub !== hub,
    );
  };

  const loadWorkerDetails = async (
    hub: SingleProcessHub,
    workersMap: Readonly<Record<string, readonly WorkerSnapshot[]>>,
    stale: () => boolean,
  ): Promise<void> => {
    const entries: { readonly factoryId: string; readonly worker: WorkerSnapshot }[] = [];
    for (const [factoryId, list] of Object.entries(workersMap)) {
      for (const worker of list) {
        if (entries.length >= MAX_DETAIL_WORKERS_PER_LOAD) break;
        entries.push({ factoryId, worker });
      }
    }
    const nextDetails: Record<string, CanvasNodeRealDetails> = {};
    await Promise.all(
      entries.map(async ({ factoryId, worker }) => {
        const address = worker.address;
        let createdMs: number | null | undefined;
        let snippet: string | undefined;
        let files: readonly string[] | undefined;
        let diff: string | undefined;

        try {
          const extFn = (hub as unknown as SceneHubExtensions).getHcTerminalDetail;
          if (typeof extFn === "function") {
            const res = await extFn.call(hub, address);
            if (res.ok && res.value?.created_ms != null) createdMs = res.value.created_ms;
          } else if (hub.factoryExec != null && typeof hub.factoryExec.getHcTerminalDetail === "function") {
            const res = await hub.factoryExec.getHcTerminalDetail(address);
            if (res.ok) createdMs = res.value.created_ms;
          } else {
            const hcPort = activePorts().hcObservation;
            if (hcPort !== undefined) {
              const res = await hcPort.getHcTerminalDetail(address);
              if (res.ok) createdMs = res.createdMs;
            }
          }
        } catch {
          // Keep elapsed unknown when terminal detail is unavailable.
        }

        try {
          if (typeof hub.readWorker === "function") {
            const res = await hub.readWorker({ address, expectedFactoryId: factoryId, lines: 40 });
            if (res.ok && typeof res.value.text === "string") snippet = res.value.text;
          }
        } catch {
          // Snippet stays empty when terminal tail read fails.
        }

        const handle = worktreeHandleFromLabels(worker.labels);
        if (handle !== null) {
          if (typeof hub.worktreeStatus === "function") {
            try {
              const res = await hub.worktreeStatus(handle);
              if (res.ok) files = parseWorktreeFiles(res.value.text);
            } catch {
              // Keep files empty on transient worktree status failure.
            }
          }
          if (typeof hub.diffSummary === "function") {
            try {
              const res = await hub.diffSummary(handle);
              if (res.ok) diff = res.value.statText;
            } catch {
              // Keep diff empty on transient diff failure.
            }
          }
        }

        const previewUrl = httpPreviewUrlFromLabels(worker.labels);
        nextDetails[address] = {
          ...(createdMs !== undefined ? { createdMs } : {}),
          ...(files !== undefined ? { files } : {}),
          ...(snippet !== undefined ? { snippet } : {}),
          ...(diff !== undefined ? { diff } : {}),
          ...(previewUrl !== undefined ? { previewUrl } : {}),
          hasMStarView: hub.mstarViewBridge != null || previewUrl !== undefined,
        };
      }),
    );
    if (stale() || props.hub !== hub) return;
    untracked(() => workerDetailsByAddress.set(nextDetails));
  };

  const refreshHcObservation = async (
    hub: SingleProcessHub,
    stale: () => boolean,
  ): Promise<void> => {
    const hcPort = activePorts().hcObservation;
    if (hcPort === undefined) return;
    try {
      if (typeof hcPort.listAllHcTerminals === "function") {
        const list = await hcPort.listAllHcTerminals();
        if (!stale() && props.hub === hub && list.ok) {
          hcMachines.set(list.machines);
          hcTerminals.set(list.terminals);
        }
      }
      if (typeof hcPort.listHerdrTemplates === "function") {
        const tpl = await hcPort.listHerdrTemplates();
        if (!stale() && props.hub === hub && tpl.ok) herdrTemplates.set(tpl.templates);
      }
    } catch {
      // Observation is optional; fallback projection handles empty observations.
    }
  };

  const loadSnapshot = async (hub: SingleProcessHub, stale: () => boolean): Promise<void> => {
    const nextFactories = hub.listFactories();
    const nextAlarms = hub.listAlarms();
    const nextConversations: Record<string, ConversationSnapshot> = {};
    const nextWorkers: Record<string, readonly WorkerSnapshot[]> = {};
    const nextRepoLabels: Record<string, string> = {};

    const mountedRepos =
      typeof hub.listMountedRepos === "function" ? hub.listMountedRepos() : [];
    const repoSummary =
      mountedRepos.length === 0
        ? "未挂载仓库"
        : mountedRepos.length === 1
          ? mountedRepos[0].displayName
          : `${mountedRepos[0].displayName} 等 ${mountedRepos.length} 个仓库`;

    await Promise.all(
      nextFactories.map(async (factory) => {
        nextRepoLabels[factory.id] = repoSummary;
        const snapshot = await hub.readConversation(factory.id);
        if (snapshot !== null) nextConversations[factory.id] = snapshot;
        if (typeof hub.listWorkers === "function") {
          try {
            const res = await hub.listWorkers({ factoryId: factory.id });
            if (res.ok) nextWorkers[factory.id] = res.value.workers;
          } catch {
            // Keep empty worker list when hc is unavailable in headless/offline mode.
          }
        }
      }),
    );
    if (stale() || props.hub !== hub) return;
    let nextChief: readonly ConversationEntry[] = [];
    let nextChiefInFlight: boolean | null = null;
    if (typeof hub.listChiefMessages === "function") {
      try {
        nextChief = hub.listChiefMessages();
      } catch {
        nextChief = [];
      }
    }
    if (typeof hub.readChiefConversation === "function") {
      try {
        const chief = await hub.readChiefConversation();
        if (chief !== null) {
          if (typeof hub.listChiefMessages !== "function") nextChief = chief.entries;
          nextChiefInFlight = chief.turn.inFlight;
        }
      } catch {
        // Keep the listed chief messages when the conversation read fails.
      }
    }
    if (stale() || props.hub !== hub) return;
    let nextPinned: readonly OpenUISurfaceItem[] = [];
    if (typeof hub.listCanvasSurfaces === "function") {
      try {
        const records = hub.listCanvasSurfaces({ pinnedOnly: true });
        nextPinned = hydratePinnedCanvasSurfaces(records);
      } catch {
        nextPinned = [];
      }
    }
    untracked(() => {
      factories.set(nextFactories);
      alarms.set(nextAlarms);
      conversations.set(nextConversations);
      workersByFactory.set(nextWorkers);
      repoLabelsByFactory.set(nextRepoLabels);
      chiefMessages.set(nextChief);
      if (nextChiefInFlight !== null) chiefTurnInFlight.set(nextChiefInFlight);
      pinnedSurfaces.set(nextPinned);
      rebuild();
    });
    await Promise.all([
      refreshSceneSnapshot(hub, stale),
      loadWorkerDetails(hub, nextWorkers, stale),
      refreshHcObservation(hub, stale),
    ]);
  };

  effect(() => {
    const hub = props.hub;
    const dataDir = props.dataDir ?? null;
    const supplied = props.ports;
    let portsInstance: V3UiPorts;
    if (supplied !== undefined) {
      portsInstance = supplied;
    } else {
      portsInstance = createDefaultV3Ports({
        hub,
        dataDir,
        initialTemplates: createDefaultWorkTemplateSnapshot(),
      });
      untracked(() => defaultPorts.set(portsInstance));
    }
    let stale = false;
    void portsInstance.templates
      .load()
      .then((loaded) => {
        if (stale || props.hub !== hub) return;
        untracked(() => {
          const snapshot =
            loaded.roleCards.length > 0 ? loaded : createDefaultWorkTemplateSnapshot();
          templateSnapshot.set(snapshot);
          savedTemplateSnapshot.set(snapshot);
          templateSaveNotice.set(null);
        });
      })
      .catch(() => {
        if (stale || props.hub !== hub) return;
        untracked(() => {
          const snapshot = createDefaultWorkTemplateSnapshot();
          templateSnapshot.set(snapshot);
          savedTemplateSnapshot.set(snapshot);
        });
      });
    return () => {
      stale = true;
    };
  });

  effect(() => {
    const hub = props.hub;
    untracked(() => {
      streamingText.set({});
      chiefMessages.set([]);
      chiefTurnInFlight.set(false);
      activityRows.set({});
      gateSources.set([]);
      workersByFactory.set({});
      repoLabelsByFactory.set({});
      mindsByFactory.set({});
      workerDetailsByAddress.set({});
      hcMachines.set([]);
      hcTerminals.set([]);
      herdrTemplates.set([]);
      takingOverByActorId.set({});
      pendingHandbackConfirm.set([]);
      adoptPreviewState.set(null);
      settingsNotice.set(null);
      petCue.set({ kind: "idle", label: PET_CUE_LABELS.idle });
      pinnedSurfaces.set([]);
      dismissedSurfaceIds.set([]);
      sceneSnapshot.set(null);
      sceneDecisionArchive.clear();
      l2Delivery.set({});
      l2AttemptRevisions.clear();
      dispatchReceipt.set(null);
      externalInspectedNode.set(null);
      externalTerminalTail.set(null);
      hubSceneEvents.set([]);
      localSceneEvents.set([]);
      hubReady.set(false);
      hubFailed.set(false);
      inspectorActionNotice.set(null);
      drawerTab.set("brief");
      selectedExchangePair.set(null);
      routeNotice.set(null);
      consoleFocusAttention.set(false);
      collabFlowEnabled.set(true);
      reduceMotionEnabled.set(false);
      subCanvasActorId.set(null);
      hcLabelSyncEnabled.set(readHcLabelSyncEnabled(hub as unknown as SceneHubExtensions | null));
    });
    snapshotRefreshGuard.cancelPending();
    tailRequestSeq += 1;
    if (hub === null) {
      untracked(() => {
        factories.set([]);
        conversations.set({});
        alarms.set([]);
        workingIds.set(new Set());
        rebuild(new Set());
      });
      const timer = setTimeout(() => hubFailed.set(true), 5000);
      return () => clearTimeout(timer);
    }
    let stale = false;
    const isStale = () => stale;
    const sceneExtensions = hub as unknown as SceneHubExtensions;
    const getSceneSnapshot = sceneExtensions.getSceneSnapshot;
    const offSceneEvents =
      typeof sceneExtensions.subscribeSceneEvents === "function"
        ? sceneExtensions.subscribeSceneEvents((sceneEvent) => {
            if (stale) return;
            untracked(() => {
              hubSceneEvents.set([...hubSceneEvents(), sceneEvent].slice(-50));
              petCue.set(petCueFromSceneEvent(sceneEvent, petCue()));
            });
            if (typeof getSceneSnapshot === "function") {
              snapshotRefreshGuard.scheduleRefresh(
                () => getSceneSnapshot.call(hub),
                () => stale || props.hub !== hub,
              );
            }
          })
        : undefined;
    const recordLocalSceneEvent = (event: SceneEventIR): void => {
      if (typeof sceneExtensions.subscribeSceneEvents === "function") return;
      untracked(() => {
        localSceneEvents.set([...localSceneEvents(), event].slice(-50));
        petCue.set(petCueFromSceneEvent(event, petCue()));
      });
    };
    void hub
      .whenReady()
      .then(() => {
        if (stale) return;
        untracked(() => hubReady.set(true));
        rebuild();
        return loadSnapshot(hub, isStale);
      })
      .catch(() => {
        if (stale) return;
        untracked(() => hubFailed.set(true));
      });

    const off = hub.bus.onAny((event) => {
      if (stale) return;
      const at = formatClockTime(Date.now());
      if (event.type === "foreman.turn" && event.factoryId === CHIEF_TURN_FACTORY_ID) {
        untracked(() => chiefTurnInFlight.set(false));
        void loadSnapshot(hub, isStale);
        return;
      }
      if (event.type === "foreman.frame") {
        const { factoryId, frame } = event;
        untracked(() => {
          if (frame.kind === "text") {
            const current = streamingText();
            streamingText.set({
              ...current,
              [factoryId]: (current[factoryId] ?? "") + frame.text,
            });
          } else {
            const row = frameActivity(frame, at);
            const current = activityRows();
            activityRows.set({
              ...current,
              [factoryId]: [...(current[factoryId] ?? []), row],
            });
            rebuild();
          }
        });
        return;
      }
      if (event.type === "foreman.worker") {
        untracked(() => {
          gateSources.set(
            appendGateEvent(gateSources(), {
              type: "foreman.worker",
              factoryId: event.factoryId,
              address: event.worker.address,
              state: event.worker.state,
              at,
            }),
          );
        });
        recordLocalSceneEvent({
          id: `local-scene-${++localSceneEventSeq}`,
          kind:
            event.worker.state === "blocked"
              ? "actor_blocked"
              : event.worker.state === "done" || event.worker.state === "completed"
                ? "deliverable_ready"
                : "actor_progressed",
          occurredAtMs: Date.now(),
          actorId: event.worker.address,
          factoryId: event.factoryId,
          label: event.worker.state,
        });
        void loadSnapshot(hub, isStale);
        return;
      }
      if (event.type === "foreman.alarm") {
        untracked(() => {
          gateSources.set(
            appendGateEvent(gateSources(), {
              type: "foreman.alarm",
              alarmId: event.alarm.alarmId,
              factoryId: event.alarm.factoryId,
              at,
            }),
          );
        });
        recordLocalSceneEvent({
          id: `local-scene-${++localSceneEventSeq}`,
          kind: "decision_requested",
          occurredAtMs: Date.now(),
          factoryId: event.alarm.factoryId ?? undefined,
          label: event.alarm.reason,
        });
        void loadSnapshot(hub, isStale);
        return;
      }
      if (event.type === "foreman.turn") {
        untracked(() => {
          gateSources.set(
            appendGateEvent(gateSources(), {
              type: "foreman.turn",
              factoryId: event.factoryId,
              status: event.status,
              at,
            }),
          );
          const nextWorking = new Set(workingIds());
          nextWorking.delete(event.factoryId);
          workingIds.set(nextWorking);
          const nextDrafts = { ...streamingText() };
          delete nextDrafts[event.factoryId];
          streamingText.set(nextDrafts);
          rebuild(nextWorking);
        });
        recordLocalSceneEvent({
          id: `local-scene-${++localSceneEventSeq}`,
          kind:
            event.status === "completed"
              ? "deliverable_ready"
              : event.status === "failed"
                ? "actor_blocked"
                : "actor_progressed",
          occurredAtMs: Date.now(),
          factoryId: event.factoryId,
          label: event.status,
        });
        void loadSnapshot(hub, isStale);
        return;
      }
      if (event.type === "foreman.episode") {
        const factoryId = event.event.factoryId;
        untracked(() => {
          gateSources.set(
            appendGateEvent(gateSources(), {
              type: "foreman.turn",
              factoryId,
              status: event.event.status,
              at,
            }),
          );
          const nextWorking = new Set(workingIds());
          nextWorking.delete(factoryId);
          workingIds.set(nextWorking);
          rebuild(nextWorking);
        });
        void loadSnapshot(hub, isStale).then(() => {
          if (stale) return;
          untracked(() => {
            const nextDrafts = { ...streamingText() };
            delete nextDrafts[factoryId];
            streamingText.set(nextDrafts);
          });
        });
      }
    });

    return () => {
      stale = true;
      snapshotRefreshGuard.cancelPending();
      tailRequestSeq += 1;
      off();
      offSceneEvents?.();
    };
  });

  // Esc priority: transient shell surfaces close before canvas/drawer handlers fire.
  effect(() => {
    if (!petPopoverOpen()) return;
    return keymap.bind("escape", () => petPopoverOpen.set(false));
  });
  effect(() => {
    if (!projectMenuOpen()) return;
    return keymap.bind("escape", () => projectMenuOpen.set(false));
  });
  effect(() => {
    if (!creating()) return;
    return keymap.bind("escape", () => {
      creating.set(false);
      newName.set("");
      createFailed.set(false);
    });
  });

  effect(() => {
    const hub = props.hub;
    const factoryId = selected()?.factoryId ?? null;
    if (hub === null || typeof hub.setChiefSelectedFactory !== "function") return;
    hub.setChiefSelectedFactory(factoryId === null ? null : (factoryId as FactoryId));
    return () => {
      hub.setChiefSelectedFactory?.(null);
    };
  });

  effect(() => {
    const seq = props.petJumpSeq?.() ?? 0;
    if (seq === 0 || seq === lastPetJumpSeq) return;
    lastPetJumpSeq = seq;
    untracked(() => {
      hubOpen.set(true);
      if (isNarrow()) {
        activeView.set("canvas");
      }
      const pending = l2Cards().find((card) => card.resolvedOptionId === null);
      highlightedL2Id.set(pending?.id ?? null);
    });
  });

  const selected = () => {
    const state = foreman();
    return factoryById(state, state.selectedFactoryId);
  };

  const factoriesById = (): Readonly<Record<string, Factory>> => {
    const map: Record<string, Factory> = {};
    for (const factory of factories()) map[factory.id] = factory;
    return map;
  };

  const scopeFactoryId = (): string | null => {
    const scope = projectScope();
    return scope === "all" ? null : scope;
  };

  const clusters = (): readonly FactoryClusterItem[] => {
    const list = projectFactoryClusters({
      factories: factories(),
      conversations: conversations(),
      alarms: alarms(),
      workingFactoryIds: workingIds(),
      workersByFactory: workersByFactory(),
      workerDetailsByAddress: workerDetailsByAddress(),
      mindsByFactory: mindsByFactory(),
      repoLabelsByFactory: repoLabelsByFactory(),
      isMindLive: (factoryId) => isFactoryMindConnected(props.hub, factoryId),
    });
    const scope = scopeFactoryId();
    return scope === null ? list : list.filter((cluster) => cluster.id === scope);
  };

  const l2SceneDecisions = (): readonly SceneDecisionIR[] => {
    const out: SceneDecisionIR[] = [];
    const seen = new Set<string>();
    for (const decision of sceneSnapshot()?.decisions ?? []) {
      if (seen.has(decision.id)) continue;
      seen.add(decision.id);
      out.push(decision);
    }
    for (const id of new Set([...Object.keys(l2Resolved()), ...Object.keys(l2Delivery())])) {
      if (seen.has(id)) continue;
      const archived = sceneDecisionArchive.get(id);
      if (archived !== undefined) {
        seen.add(id);
        out.push(archived);
      }
    }
    const globalAlarmIds = new Set(alarms().filter((a) => a.factoryId === null).map((a) => a.alarmId));
    return out.filter((decision) => !globalAlarmIds.has(decision.id));
  };

  const l2Cards = (): readonly L2DecisionCardItem[] => {
    const cards = projectUnifiedL2Cards(alarms(), l2SceneDecisions(), l2Selections(), l2Resolved(), factoriesById(), l2Delivery());
    const scope = scopeFactoryId();
    return scope === null ? cards : cards.filter((card) => card.factoryId === scope);
  };

  const pendingL2Cards = () =>
    l2Cards().filter((card) => card.resolvedOptionId === null);

  const runningLaneCount = () =>
    clusters().reduce(
      (sum, cluster) =>
        sum +
        cluster.lanes.filter(
          (lane) =>
            lane.orche.status === "running" ||
            lane.workers.some((worker) => worker.status === "running"),
        ).length,
      0,
    );

  const gateEvents = () => {
    const sources: GateEventSource[] = [...gateSources()];
    const hub = props.hub;
    if (hub != null) {
      const hc = hub.hcEvents;
      if (hc != null) {
        const stats = hc.stats();
        sources.push({
          type: "v2.consumer",
          name: "hcEvents",
          status: `${hc.isRunning() ? "active" : "idle"} · events=${stats.totalEvents} filtered=${stats.titleNoiseFiltered} fwd=${stats.forwarded} modelCalls=${stats.modelCalls}`,
        });
      }
      const outbox = hub.outboxIngestor;
      if (outbox != null) {
        const stats = outbox.stats();
        sources.push({
          type: "v2.consumer",
          name: "outboxIngestor",
          status: `${outbox.isRunning() ? "active" : "idle"} · scans=${stats.scans} ingested=${stats.ingested} dup=${stats.duplicates} quarantined=${stats.quarantined}`,
        });
      }
    }
    return buildGateEventLines(sources);
  };

  const l1Messages = (): readonly HubAssistantL1Item[] => {
    const items: HubAssistantL1Item[] = [];
    const byId = factoriesById();
    const pinnedIdSet = new Set(pinnedSurfaces().map((item) => item.surfaceId));
    const dismissedSet = new Set(dismissedSurfaceIds());
    const chiefName = assistantName();
    for (const entry of chiefMessages()) {
      if (entry.role === "foreman") {
        const stripped = stripMstarIntentBlock(entry.text).trim();
        items.push({
          id: `chief-${entry.sequence}`,
          at: safeClockTime(entry.occurredAt),
          sortAtMs: Date.parse(entry.occurredAt),
          sender: chiefName,
          title: "回复",
          text: stripped.length > 0 ? stripped : CHIEF_INTENT_ONLY_FALLBACK,
          factoryId: CHIEF_TURN_FACTORY_ID,
          targetNodeId: null,
        });
      } else if (entry.role === "turn-failed") {
        items.push({
          id: `chief-${entry.sequence}`,
          at: safeClockTime(entry.occurredAt),
          sortAtMs: Date.parse(entry.occurredAt),
          sender: chiefName,
          title: "回复未完成",
          text: "本轮回复未完成，可继续留言或检查告警。",
          factoryId: CHIEF_TURN_FACTORY_ID,
          targetNodeId: null,
        });
      }
    }
    for (const [factoryId, snapshot] of Object.entries(conversations())) {
      const factoryName = byId[factoryId]?.name ?? factoryId;
      for (const entry of snapshot.entries) {
        if (entry.role === "foreman") {
          const displayText = stripMstarIntentBlock(entry.text);
          if (displayText.trim() === "") continue;
          const surfaceId = `assistant-${factoryId}-${entry.sequence}`;
          const parsedSurface = parseAssistantTransientCached({
            text: entry.text,
            surfaceId,
            streaming: false,
          });
          const isPinned = pinnedIdSet.has(surfaceId);
          items.push({
            id: `${factoryId}-${entry.sequence}`,
            at: safeClockTime(entry.occurredAt),
            sortAtMs: Date.parse(entry.occurredAt),
            sender: factoryName,
            title: `${factoryName} 汇报`,
            text: displayText,
            factoryId,
            targetNodeId: factoryId,
            ...(parsedSurface !== null
              ? {
                  surfaceId,
                  surfacePinned: isPinned,
                  surfaceProjected: isPinned || !dismissedSet.has(surfaceId),
                }
              : {}),
          });
        } else if (entry.role === "turn-failed") {
          items.push({
            id: `${factoryId}-${entry.sequence}`,
            at: safeClockTime(entry.occurredAt),
            sortAtMs: Date.parse(entry.occurredAt),
            sender: factoryName,
            title: `${factoryName} 回复未完成`,
            text: "本轮回复未完成，可继续留言或检查告警。",
            factoryId,
            targetNodeId: factoryId,
          });
        }
      }
      const draft = streamingText()[factoryId];
      if (draft && stripMstarIntentBlock(draft).trim() !== "") {
        const streamSurfaceId = `stream-${factoryId}`;
        const parsedStream = parseAssistantTransientCached({
          text: draft,
          surfaceId: streamSurfaceId,
          streaming: true,
        });
        const isPinned = pinnedIdSet.has(streamSurfaceId);
        const nowMs = Date.now();
        items.push({
          id: `${factoryId}-streaming`,
          at: formatClockTime(nowMs),
          sortAtMs: nowMs,
          sender: factoryName,
          title: `${factoryName} 生成中`,
          text: stripMstarIntentBlock(draft),
          factoryId,
          targetNodeId: factoryId,
          ...(parsedStream !== null
            ? {
                surfaceId: streamSurfaceId,
                surfacePinned: isPinned,
                surfaceProjected: isPinned || !dismissedSet.has(streamSurfaceId),
              }
            : {}),
        });
      }
    }
    return items;
  };

  const userMessages = (): readonly HubAssistantUserItem[] => {
    const items: HubAssistantUserItem[] = [];
    for (const entry of chiefMessages()) {
      if (entry.role !== "human") continue;
      const displayText = stripMstarIntentBlock(entry.text);
      if (displayText.trim() === "") continue;
      items.push({
        id: `chief-u-${entry.sequence}`,
        at: safeClockTime(entry.occurredAt),
        sortAtMs: Date.parse(entry.occurredAt),
        text: displayText,
        factoryId: CHIEF_TURN_FACTORY_ID,
        sender: "user",
      });
    }
    for (const [factoryId, snapshot] of Object.entries(conversations())) {
      for (const entry of snapshot.entries) {
        if (entry.role === "human") {
          const displayText = stripMstarIntentBlock(entry.text);
          if (displayText.trim() === "") continue;
          items.push({
            id: `${factoryId}-u-${entry.sequence}`,
            at: safeClockTime(entry.occurredAt),
            sortAtMs: Date.parse(entry.occurredAt),
            text: displayText,
            factoryId,
            sender: "user",
          });
        }
      }
    }
    return [...items, ...localMessages()];
  };

  const sceneIr = (): FactorySceneIR => {
    const cached = sceneSnapshot();
    const takingMap = takingOverByActorId();
    const details = workerDetailsByAddress();
    let base: FactorySceneIR;
    if (cached !== null) {
      base = cached;
    } else {
      const hub = props.hub;
      const hcStats = hub?.hcEvents != null ? hub.hcEvents.stats() : null;
      const factoryRepos: Record<string, SceneRepoRefIR[]> = {};
      if (hub !== null && typeof hub.listMountedRepos === "function") {
        for (const repo of hub.listMountedRepos()) {
          const boundFactoryId = hub.repoBindingFor?.(repo.repoHandle) ?? null;
          if (boundFactoryId === null) continue;
          const bucket = factoryRepos[boundFactoryId] ?? [];
          bucket.push({
            repoHandle: repo.repoHandle,
            displayName: repo.displayName,
            defaultBranch: repo.defaultBranch,
          });
          factoryRepos[boundFactoryId] = bucket;
        }
      }
      base = projectSceneIr({
        clusters: clusters(),
        alarms: alarms(),
        mindsByFactory: mindsByFactory(),
        machines: hcMachines(),
        terminals: hcTerminals(),
        filteredNoiseCount: hcStats !== null ? hcStats.titleNoiseFiltered : gateSources().length,
        factoryRepos,
      });
    }
    const overlayLocal = Object.keys(takingMap).length > 0;
    const actors = base.actors.map((actor) => {
      const taking = actorTakeoverKeys(actor).some((key) => takingMap[key] === true);
      const createdMs = details[actor.address]?.createdMs;
      const previewUrl = details[actor.address]?.previewUrl ?? actor.previewUrl;
      if (
        !taking &&
        (createdMs === undefined || createdMs === null) &&
        previewUrl === actor.previewUrl
      ) {
        return actor;
      }
      return {
        ...actor,
        ...(taking ? { state: "taking_over" as const, takingOver: true } : {}),
        ...(createdMs !== undefined && createdMs !== null ? { createdMs } : {}),
        ...(previewUrl !== undefined
          ? { previewUrl, hasMStarView: true }
          : {}),
      };
    });
    if (!overlayLocal) return { ...base, actors };
    return {
      ...base,
      actors,
      factories: base.factories.map((factory) => ({
        ...factory,
        takingOverCount: actors.filter((actor) => actor.factoryId === factory.id && actor.takingOver).length,
      })),
      summary: {
        ...base.summary,
        takingOverActors: actors.filter((actor) => actor.takingOver).length,
      },
    };
  };

  const sceneEvents = (): readonly SceneEventIR[] => [...hubSceneEvents(), ...localSceneEvents()];

  const scopeSceneIr = (rawIr: FactorySceneIR, scope: string): FactorySceneIR => {
    const actors = rawIr.actors.filter((actor) => actor.factoryId === scope);
    const actorIds = new Set(actors.map((actor) => actor.id));
    const machineIds = new Set(actors.map((actor) => actor.machineId));
    const factories = rawIr.factories.filter((factory) => factory.id === scope);
    const decisions = rawIr.decisions.filter(
      (decision) => decision.factoryId === undefined || decision.factoryId === scope,
    );
    return {
      ...rawIr,
      factories,
      machines: rawIr.machines.filter((machine) => machineIds.has(machine.id)),
      actors,
      exchanges: (rawIr.exchanges ?? []).filter((pair) => actorIds.has(pair.actorAId) || actorIds.has(pair.actorBId)),
      recentExchanges: (rawIr.recentExchanges ?? []).filter(
        (exchange) => actorIds.has(exchange.fromActorId) || actorIds.has(exchange.toActorId),
      ),
      decisions,
      memories: rawIr.memories.filter(
        (memory) => memory.factoryId === undefined || memory.factoryId === scope,
      ),
      summary: {
        ...rawIr.summary,
        activeFactories: factories.length,
        runningActors: actors.filter((actor) => actor.state === "working").length,
        externalActors: actors.filter((actor) => actor.kind === "external_hc").length,
        pendingDecisions: decisions.length,
        takingOverActors: actors.filter((actor) => actor.takingOver).length,
        blockedActors: actors.filter((actor) => actor.state === "blocked").length,
      },
    };
  };

  const scopedSceneIr = (): FactorySceneIR => {
    const scope = scopeFactoryId();
    const rawIr = sceneIr();
    return scope === null ? rawIr : scopeSceneIr(rawIr, scope);
  };

  const canvasIr = (): FactorySceneIR => {
    const ir = scopedSceneIr();
    const pending = pendingL2Cards();
    const sceneById = new Map(l2SceneDecisions().map((decision) => [decision.id, decision] as const));
    const decisions: SceneDecisionIR[] = pending.map((card) => {
      const existing = sceneById.get(card.id) ?? ir.decisions.find((d) => d.id === card.id);
      if (existing !== undefined) return existing;
      return {
        id: card.id,
        ...(card.factoryId !== "" && card.factoryId !== "global" ? { factoryId: card.factoryId } : {}),
        ...(card.targetActorId !== undefined ? { actorId: card.targetActorId } : {}),
        title: card.title,
        summary: card.action,
        options: card.options.map((opt) => ({
          id: opt.id,
          label: opt.label,
          ...(opt.detail !== "" ? { impactSummary: opt.detail } : {}),
        })),
        createdMs: card.sortAtMs ?? 0,
        ...(card.source !== undefined ? { source: card.source } : {}),
        ...(card.targetAlias !== undefined ? { targetAlias: card.targetAlias } : {}),
      };
    });
    return { ...ir, decisions, summary: { ...ir.summary, pendingDecisions: pending.length } };
  };

  const assistantTimeline = (): readonly HubTimelineItem[] => {
    const base: HubTimelineItem[] = [
      ...userMessages().map(
        (message): HubTimelineItem => ({ kind: "user", at: message.at, sortAtMs: message.sortAtMs, message }),
      ),
      ...l1Messages().map(
        (message): HubTimelineItem => ({ kind: "l1", at: message.at, sortAtMs: message.sortAtMs, message }),
      ),
      ...l2Cards().map((card): HubTimelineItem => {
        const alarm = alarms().find((item) => item.alarmId === card.id);
        const at = alarm !== undefined ? safeClockTime(alarm.createdAt) : (card.resolvedAt ?? "");
        const parsedMs = alarm !== undefined ? Date.parse(alarm.createdAt) : Number.NaN;
        const sortAtMs = card.sortAtMs ?? (Number.isFinite(parsedMs) ? parsedMs : undefined);
        return { kind: "l2", at, sortAtMs, card };
      }),
    ];
    let latestAt = "";
    for (const item of base) {
      if (item.at > latestAt) latestAt = item.at;
    }
    const ir = scopedSceneIr();
    const pendingExperience = ir.memories.reduce((sum, memory) => sum + memory.pendingCount, 0);
    return [
      ...base,
      {
        kind: "snapshot",
        at: latestAt || formatClockTime(Date.now()),
        sortAtMs: Number.POSITIVE_INFINITY,
        id: "global-summary",
        lines: [
          `${ir.summary.runningActors} 条线在推进`,
          `${pendingL2Cards().length} 件等你拿主意`,
          `${pendingExperience} 条新经验待点头`,
        ],
      },
    ];
  };

  const isAnyFactoryWorking = () => {
    const selectedId = selected()?.factoryId;
    if (selectedId !== undefined) {
      return (
        workingIds().has(selectedId) ||
        conversations()[selectedId]?.turn.inFlight === true
      );
    }
    return workingIds().size > 0;
  };

  const isComposerBusy = () => isAnyFactoryWorking() || chiefTurnInFlight();

  const activeHandoffHeader = (): HandoffHeaderRecord | null => {
    const hub = props.hub;
    const factoryId = selected()?.factoryId ?? factories()[0]?.id ?? null;
    if (hub === null || factoryId === null || typeof hub.handoffHeader !== "function") {
      return null;
    }
    try {
      return hub.handoffHeader(factoryId as FactoryId);
    } catch {
      return null;
    }
  };

  const contextSegments = () => {
    const activeFactoryId = selected()?.factoryId ?? factories()[0]?.id ?? null;
    const activeCluster = clusters().find((cluster) => cluster.id === activeFactoryId) ?? null;
    const pendingCandidates =
      activeCluster?.mind.candidates.filter((item) => item.status === "pending").length ?? 0;
    const recentTurnCount =
      activeFactoryId !== null
        ? (conversations()[activeFactoryId]?.entries.length ?? 0)
        : 0;
    return projectContextSegments({
      handoffHeader: activeHandoffHeader(),
      pendingL2Count: pendingL2Cards().length,
      pendingCandidateCount: pendingCandidates,
      mindLabel: activeCluster?.mind.label,
      mindRev: activeCluster?.mind.rev,
      cognitionCount: activeCluster?.mind.cognitionCount,
      recentTurnCount,
      inboxDeltaCount: gateSources().length,
      assistantName: assistantName(),
    });
  };

  const dynamicSurfaceContext = (): DynamicSurfaceContext => ({
    view: activeView(),
    selectedFactoryId: selected()?.factoryId ?? null,
    selectedNodeId: selectedNodeId(),
    assistantName: assistantName(),
  });

  const liveSource = (): LiveRefDataSource => ({
    clusters: clusters(),
    pendingL2Cards: pendingL2Cards(),
    allL2Cards: l2Cards(),
    gateEvents: gateEvents(),
    selectedFactoryId: selected()?.factoryId ?? null,
    selectedNodeId: selectedNodeId(),
  });

  const dynamicSurfaces = (): readonly OpenUISurfaceItem[] => {
    const pinned = pinnedSurfaces();
    const pinnedIdSet = new Set(pinned.map((item) => item.surfaceId));
    const pinnedDslSet = new Set(pinned.map((item) => item.outcome.dsl.trim()));
    const dismissedSet = new Set(dismissedSurfaceIds());
    const transient: OpenUISurfaceItem[] = [];
    const streamingFactories = new Set<string>();

    // Only Hub chief assistant (`小星`) streaming/settled replies may emit OpenUI boards.
    // Factory `orche` worker outputs / `outbox` are never read here.
    for (const [factoryId, draft] of Object.entries(streamingText())) {
      if (!draft) continue;
      const surfaceId = `stream-${factoryId}`;
      const parsed = parseAssistantTransientCached({
        text: draft,
        surfaceId,
        streaming: true,
      });
      if (parsed === null) continue;
      streamingFactories.add(factoryId);
      const dslTrimmed = parsed.outcome.dsl.trim();
      if (
        !pinnedIdSet.has(surfaceId) &&
        !pinnedDslSet.has(dslTrimmed) &&
        !dismissedSet.has(surfaceId)
      ) {
        transient.push(parsed);
      }
    }

    for (const [factoryId, snapshot] of Object.entries(conversations())) {
      if (streamingFactories.has(factoryId)) continue;
      for (let i = snapshot.entries.length - 1; i >= 0; i--) {
        const entry = snapshot.entries[i];
        if (entry.role !== "foreman") continue;
        const surfaceId = `assistant-${factoryId}-${entry.sequence}`;
        const parsed = parseAssistantTransientCached({
          text: entry.text,
          surfaceId,
          streaming: false,
        });
        if (parsed === null) continue;
        const dslTrimmed = parsed.outcome.dsl.trim();
        if (
          !pinnedIdSet.has(surfaceId) &&
          !pinnedDslSet.has(dslTrimmed) &&
          !dismissedSet.has(surfaceId)
        ) {
          transient.push(parsed);
        }
        break;
      }
    }

    return [...pinned, ...transient];
  };

  const inspectedNode = (): CanvasNodeItem | null => {
    const targetId = selectedNodeId();
    if (targetId === null) return null;
    for (const cluster of clusters()) {
      for (const lane of cluster.lanes) {
        if (lane.orche.id === targetId) return lane.orche;
        const found = lane.workers.find((worker) => worker.id === targetId);
        if (found !== undefined) return found;
      }
    }
    const external = externalInspectedNode();
    return external !== null && external.id === targetId ? external : null;
  };

  const inspectedMind = (): MindcoreNodeSnapshot | null => {
    const factoryId = selectedMindFactoryId() ?? inspectedNode()?.factoryId ?? null;
    if (factoryId === null) return null;
    if (factoryId === "hub") return mindsByFactory()["hub"] ?? null;
    return clusters().find((cluster) => cluster.id === factoryId)?.mind ?? null;
  };

  const inspectedSceneMemory = (): SceneMemoryIR | null => {
    const factoryId = inspectedActor()?.factoryId ?? inspectedNode()?.factoryId;
    if (factoryId === undefined || factoryId === "" || factoryId === "hub") return null;
    return sceneIr().memories.find((m) => m.scope === "factory" && m.factoryId === factoryId) ?? null;
  };

  const inspectedHarnessSummary = (): SceneHarnessSummaryIR | null => {
    const factoryId = inspectedActor()?.factoryId ?? inspectedNode()?.factoryId;
    if (factoryId === undefined || factoryId === "") return null;
    return sceneIr().factories.find((f) => f.id === factoryId)?.harnessSummary ?? null;
  };

  const inspectedExternalTerminalTail = (): ExternalTerminalTailView | null => {
    const tail = externalTerminalTail();
    const node = inspectedNode();
    if (tail === null || node === null || tail.address !== node.addr) return null;
    return tail;
  };

  const inspectedL2Card = () => {
    const node = inspectedNode();
    if (node === null || node.l2CardId === null) return null;
    return l2Cards().find((card) => card.id === node.l2CardId) ?? null;
  };

  const snapshotReflectsActorTakingOver = (
    actorId: string,
    keys: Iterable<string>,
    expected: boolean,
    snapshot: FactorySceneIR | null = sceneSnapshot(),
  ): boolean => {
    const keySet = new Set(keys);
    if (snapshot === null) return false;
    const actor = snapshot.actors.find(
      (item) =>
        item.id === actorId ||
        keySet.has(item.id) ||
        actorTakeoverKeys(item).some((key) => keySet.has(key)),
    );
    if (actor === undefined) return !expected;
    const takingOver = actor.takingOver || actor.state === "taking_over";
    return expected ? takingOver : !takingOver;
  };

  const reconcilePendingHandbacks = (snapshot: FactorySceneIR): void => {
    const pending = pendingHandbackConfirm();
    if (pending.length === 0) return;
    const remaining: { readonly actorId: string; readonly keys: readonly string[] }[] = [];
    const clearedKeys = new Set<string>();
    let clearedAny = false;
    for (const entry of pending) {
      if (snapshotReflectsActorTakingOver(entry.actorId, entry.keys, false, snapshot)) {
        for (const key of entry.keys) clearedKeys.add(key);
        clearedAny = true;
      } else {
        remaining.push(entry);
      }
    }
    if (!clearedAny) return;
    pendingHandbackConfirm.set(remaining);
    if (clearedKeys.size > 0) {
      const next = { ...takingOverByActorId() };
      for (const key of clearedKeys) delete next[key];
      takingOverByActorId.set(next);
    }
    if (remaining.length === 0) {
      if (petCue().kind === "taking_over") {
        petCue.set({ kind: "idle", label: PET_CUE_LABELS.idle });
      }
      inspectorActionNotice.set("已交还给团队继续处理。");
      composerStatus.set("已交还给团队继续处理。");
    }
  };

  const inspectedActor = (): SceneActorIR | null => {
    const node = inspectedNode();
    if (node === null) return null;
    return (
      sceneIr().actors.find(
        (item) =>
          item.id === node.id ||
          (item.address === node.addr && item.factoryId === node.factoryId),
      ) ?? null
    );
  };

  const isNodeTakingOver = (node: CanvasNodeItem | null): boolean => {
    if (node === null) return false;
    if (
      takingOverByActorId()[node.id] === true ||
      takingOverByActorId()[`${node.factoryId}:${node.addr}`] === true
    ) {
      return true;
    }
    const actor = sceneIr().actors.find(
      (item) =>
        item.id === node.id ||
        (item.address === node.addr && item.factoryId === node.factoryId),
    );
    return actor !== undefined && (actor.takingOver || actor.state === "taking_over");
  };

  const handleSettingsPress = (): void => {
    settingsNotice.set(null);
    activeView.set("settings");
  };

  const anyMindLive = () =>
    factories().some((factory) => isFactoryMindConnected(props.hub, factory.id)) ||
    isFactoryMindConnected(props.hub, "hub");

  const globalAlarms = () =>
    alarms().filter((alarm) => alarm.factoryId === null && alarm.acknowledgedAt === null);

  const acknowledgeGlobalAlarm = async (alarmId: string): Promise<void> => {
    const hub = props.hub;
    if (hub === null) return;
    hub.acknowledgeAlarm(alarmId);
    if (disposed || props.hub !== hub) return;
    await loadSnapshot(hub, isDisposed);
  };

  const openModelDrawer = (): void => {
    const request = ++modelLoadSeq;
    modelOpen.set(true);
    const hub = props.hub;
    const tier = props.catalogTier;
    const selectedModel = props.modelSelection;
    const factoryId = untracked(() => selected()?.factoryId ?? null);
    drawerView.set(
      modelDrawerState({
        tier,
        catalog: null,
        selected: selectedModel,
        sessionOpen: false,
        advertised: [],
        current: null,
        loading: tier === "catalog",
        error: null,
      }),
    );
    void (async () => {
      let catalog: ExternalBrainModelCatalog | null = null;
      let catalogError: string | null = null;
      let sessionOpen = false;
      let advertised: readonly ExternalBrainModel[] = [];
      let current: ExternalBrainModel | null = null;
      if (tier === "catalog" || tier === "default_only") {
        if (hub !== null) {
          const result = await hub.listModels();
          if (result.ok) catalog = result.value;
          else if (tier === "catalog") catalogError = "暂时无法读取模型目录";
        } else if (tier === "catalog") {
          catalogError = "暂时无法读取模型目录";
        }
      } else if (tier === "session_advertised" && factoryId !== null && hub !== null) {
        const [advertisedResult, currentResult] = await Promise.all([
          hub.advertisedModels(factoryId as FactoryId),
          hub.currentModel(factoryId as FactoryId),
        ]);
        if (advertisedResult.ok) {
          sessionOpen = true;
          advertised = advertisedResult.value;
          current = currentResult.ok ? currentResult.value : null;
        }
      }
      if (request !== modelLoadSeq) return;
      drawerView.set(
        modelDrawerState({
          tier,
          catalog,
          selected: selectedModel,
          sessionOpen,
          advertised,
          current,
          loading: false,
          error: catalogError,
        }),
      );
    })();
  };

  const closeModelDrawer = (): void => {
    modelLoadSeq += 1;
    modelOpen.set(false);
  };

  const openInspector = (nodeId: string, mode: "brief" | "mind"): void => {
    tailRequestSeq += 1;
    externalTerminalTail.set(null);
    externalInspectedNode.set(null);
    inspectorActionNotice.set(null);
    selectedExchangePair.set(null);
    if (mode === "mind" && (nodeId === "hub" || nodeId === "mind:hub")) {
      selectedMindFactoryId.set("hub");
      selectedNodeId.set(null);
      memoryScope.set("hub");
      inspectorMode.set("mind");
      drawerMode.set("memory");
      if (isNarrow()) hubOpen.set(false);
      return;
    }
    const list = clusters();
    if (mode === "mind") {
      const cluster =
        list.find((item) => item.mind.id === nodeId || item.id === nodeId) ?? null;
      const scopeKey =
        cluster?.id ?? (mindsByFactory()[nodeId] !== undefined ? nodeId : null);
      if (scopeKey === null) return;
      selectedMindFactoryId.set(scopeKey);
      selectedNodeId.set(null);
      memoryScope.set(scopeKey);
      inspectorMode.set("mind");
      drawerTab.set("mind");
      drawerMode.set("memory");
      if (cluster !== null) {
        foreman.set(selectFactory(foreman(), cluster.id));
      }
      if (isNarrow()) hubOpen.set(false);
      return;
    }

    for (const cluster of list) {
      for (const lane of cluster.lanes) {
        if (lane.orche.id === nodeId || lane.workers.some((worker) => worker.id === nodeId)) {
          selectedNodeId.set(nodeId);
          selectedMindFactoryId.set(cluster.id);
          inspectorMode.set("brief");
          drawerTab.set("brief");
          drawerMode.set("node");
          foreman.set(selectFactory(foreman(), cluster.id));
          if (isNarrow()) hubOpen.set(false);
          return;
        }
      }
    }

    const fallbackCluster =
      list.find((item) => item.id === nodeId || item.mind.id === nodeId) ?? null;
    if (fallbackCluster !== null) {
      selectedMindFactoryId.set(fallbackCluster.id);
      selectedNodeId.set(fallbackCluster.lanes[0]?.orche.id ?? null);
      inspectorMode.set(fallbackCluster.lanes.length > 0 ? "brief" : "mind");
      drawerTab.set(fallbackCluster.lanes.length > 0 ? "brief" : "mind");
      drawerMode.set("node");
      foreman.set(selectFactory(foreman(), fallbackCluster.id));
      if (isNarrow()) hubOpen.set(false);
    }
  };

  const synthesizeNodeFromActor = (actor: SceneActorIR): CanvasNodeItem => {
    const status: CanvasNodeItem["status"] =
      actor.state === "blocked"
        ? "blocked"
        : actor.state === "done"
          ? "done"
          : actor.state === "waiting_decision" || actor.state === "taking_over"
            ? "attention"
            : "running";
    return {
      id: actor.id,
      factoryId: actor.factoryId || actor.machineId,
      parentId: null,
      kind: "worker",
      roleLabel: actor.role === "external" ? "外部协作" : bossRoleLabel(actor.role, detailMode()),
      title: actor.title,
      addr: actor.address,
      harness: actor.engineProfile ?? "未提供",
      model: actor.modelName ?? "未提供",
      worktree: actor.branch ?? "未提供",
      status,
      statusText: bossStatusLabel(status, detailMode()),
      elapsed: formatSceneElapsed(actor.createdMs, Date.now()),
      createdMs: actor.createdMs,
      hetero: false,
      brief: actor.statusSummary,
      l2CardId: null,
      hasMStarView: actor.hasMStarView,
      mstarViewLabel: null,
      files: actor.touchedFiles ?? [],
      snippet: actor.snippet ?? "",
      diff: actor.diffSummary ?? "",
    };
  };

  const loadExternalTerminalTail = (address: string, factoryId?: string): void => {
    const hub = props.hub;
    const seq = ++tailRequestSeq;
    if (hub === null || address.trim() === "") {
      externalTerminalTail.set({ address, status: "unavailable", text: "" });
      return;
    }
    externalTerminalTail.set({ address, status: "loading", text: "" });
    void readExternalTerminalTail(hub, address, factoryId).then((result) => {
      if (disposed || props.hub !== hub || seq !== tailRequestSeq) return;
      externalTerminalTail.set({ address, ...result });
    });
  };

  const openExternalActorInspector = (actor: SceneActorIR): void => {
    const node = synthesizeNodeFromActor(actor);
    loadExternalTerminalTail(actor.address, actor.factoryId);
    externalInspectedNode.set(node);
    selectedNodeId.set(node.id);
    selectedMindFactoryId.set(actor.factoryId ?? null);
    inspectorMode.set("brief");
    inspectorActionNotice.set(null);
    selectedExchangePair.set(null);
    drawerTab.set("brief");
    drawerMode.set("node");
    activeView.set("canvas");
    if (isNarrow()) hubOpen.set(false);
  };

  const jumpToL2 = (cardId?: string): void => {
    const target =
      cardId ?? pendingL2Cards()[0]?.id ?? null;
    highlightedL2Id.set(target);
    highlightSeq.set(highlightSeq() + 1);
    hubOpen.set(true);
  };

  const selectL2Option = (cardId: string, optionId: string): void => {
    bumpL2AttemptRevision(cardId);
    const next = selectL2OptionState(l2Selections(), l2Delivery(), cardId, optionId);
    l2Selections.set(next.selections);
    l2Delivery.set(next.delivery);
  };

  const confirmL2WithOption = async (cardId: string, optionOverride?: string): Promise<void> => {
    const hub = props.hub;
    const card = l2Cards().find((item) => item.id === cardId);
    if (hub === null || card === undefined) return;
    if (l2InFlightAttempts.has(cardId)) {
      composerStatus.set("确认处理中，请稍候");
      inspectorActionNotice.set("确认处理中，请稍候");
      return;
    }
    l2InFlightAttempts.add(cardId);
    try {
      const attemptRevision = bumpL2AttemptRevision(cardId);
      const isAttemptStale = (): boolean =>
        disposed || props.hub !== hub || l2AttemptRevisions.get(cardId) !== attemptRevision;

      const attempt = await runL2ConfirmationAttempt({
        card,
        ...(optionOverride !== undefined ? { optionOverride } : {}),
        selection: l2Selections()[cardId] ?? null,
        recordDecision: (request) => activePorts().mstarView.recordDecision(request),
        hub: hub as unknown as Parameters<typeof executeL2Confirmation>[0],
        onRecordedMessage: (message) => {
          if (!isAttemptStale()) inspectorActionNotice.set(message);
        },
        isStale: isAttemptStale,
      });
      if (disposed || props.hub !== hub) return;
      const revisionMismatch = l2AttemptRevisions.get(cardId) !== attemptRevision;
      if (revisionMismatch && attempt?.persistedStale !== true) {
        // A cancelled attempt may still have settled an in-flight write upstream; adopt server state.
        await loadSnapshot(hub, isDisposed);
        if (!disposed && props.hub === hub) {
          if (composerStatus() === "确认处理中，请稍候") composerStatus.set("改选尚未确认，请重新确认最新选项。");
          if (inspectorActionNotice() === "确认处理中，请稍候") inspectorActionNotice.set("改选尚未确认，请重新确认最新选项。");
        }
        return;
      }
      if (attempt === null) return;

      const persistedLabel = attempt.persistedStale
        ? (card.options.find((opt) => opt.id === attempt.chosen)?.label ?? attempt.chosen)
        : null;
      const persistedNotice = persistedLabel !== null
        ? attempt.outcome.acknowledged
          ? `改选时在线看板已写入「${persistedLabel}」，已按已写入的选项完成确认并刷新现场。${attempt.syncNote ? ` ${attempt.syncNote}` : ""}`
          : `改选时在线看板已写入「${persistedLabel}」，但确认送达未完成；已保留该选项供重试。${attempt.syncNote ? ` ${attempt.syncNote}` : ""}`
        : null;

      l2Delivery.set(mergeL2DeliveryFeedback(l2Delivery(), card.id, attempt.deliveryFeedback));
      if (attempt.persistedStale) {
        l2Selections.set({ ...l2Selections(), [card.id]: attempt.chosen });
      }
      if (attempt.outcome.acknowledged) {
        l2Resolved.set({
          ...l2Resolved(),
          [card.id]: {
            optionId: attempt.chosen,
            resolvedAt: formatClockTime(Date.now()),
            synced: attempt.synced,
            syncNote: attempt.syncNote,
          },
        });
        if (highlightedL2Id() === card.id) highlightedL2Id.set(null);
        focusComposerSeq.set(focusComposerSeq() + 1);
        if (persistedNotice !== null) {
          inspectorActionNotice.set(persistedNotice);
          composerStatus.set(persistedNotice);
        } else if (attempt.outcome.feedback !== null) {
          composerStatus.set(attempt.outcome.feedback.text);
        } else if (!detailMode()) {
          composerStatus.set("已记录你的拍板，团队会按此继续。");
        } else if (!attempt.synced || drawerMode() === null) {
          composerStatus.set(
            attempt.syncNote ?? "已确认处理；MStar View 同步桥接尚未接入，本次选择仅保留在当前会话。",
          );
        } else {
          composerStatus.set("已确认处理，提醒角标已同步清除");
        }
      } else {
        if (attempt.deliveryRetryOnly) {
          const nextResolved = { ...l2Resolved() };
          delete nextResolved[card.id];
          l2Resolved.set(nextResolved);
          l2Selections.set({ ...l2Selections(), [card.id]: attempt.chosen });
        }
        if (persistedNotice !== null) {
          inspectorActionNotice.set(persistedNotice);
          composerStatus.set(persistedNotice);
        } else {
          composerStatus.set(attempt.outcome.feedback?.text ?? "发送失败可重试");
        }
      }
      await loadSnapshot(hub, isDisposed);
    } finally {
      l2InFlightAttempts.delete(cardId);
    }
  };

  const confirmL2 = (cardId: string): Promise<void> => confirmL2WithOption(cardId);


  const nextRouteNoticeSeq = (): number => {
    routeNoticeSeq += 1;
    return routeNoticeSeq;
  };

  const setRouteFailure = (alias: string, code: string): void => {
    const kind = aliasRouteOutcomeKind(code);
    routeNotice.set({ kind, alias, code, seq: nextRouteNoticeSeq() });
    let message: string;
    if (kind === "unadopted") message = `@${alias} 尚未认领，只读保护已拦截。`;
    else if (kind === "taking_over") message = `@${alias} 正在被接管，已暂缓发送。`;
    else if (kind === "ambiguous") message = `@${alias} 存在多个匹配目标，未发送。`;
    else if (kind === "send_failed")
      message = detailMode()
        ? `@${alias} 投递未完成（${code}），请稍后重试。`
        : `@${alias} 投递未完成，请稍后重试。`;
    else message = `未找到 @${alias}，未发送。`;
    composerStatus.set(message);
    dispatchReceipt.set({
      kind: kind === "unadopted" || kind === "taking_over" ? "blocked" : "failed",
      title: kind === "unadopted" || kind === "taking_over" ? "发送已拦截" : "发送未完成",
      text: message,
      code,
    });
  };

  const recordExchangePulse = (actorId: string | undefined, exchangeId: string, alias: string): void => {
    const ir = sceneIr();
    const cleanAlias = alias.trim().replace(/^@+/, "").toLowerCase();
    const targetActor =
      (actorId !== undefined
        ? ir.actors.find((actor) => actor.id === actorId || actor.address === actorId)
        : undefined) ??
      ir.actors.find((actor) => (actor.alias ?? "").trim().replace(/^@+/, "").toLowerCase() === cleanAlias);
    const targetRef = targetActor?.address ?? targetActor?.id ?? actorId;
    if (targetRef === undefined || targetRef.trim() === "") return;
    // Real sendToAlias hub events are hub-chief -> target address; never fabricate a random Foreman peer.
    const pulseEvent: SceneEventIR = {
      id: `local-exchange-${++localSceneEventSeq}`,
      kind: "exchange_observed",
      occurredAtMs: Date.now(),
      actorId: "hub-chief",
      fromActorId: "hub-chief",
      toActorId: targetRef,
      relatedActorId: targetRef,
      exchangeId,
      exchangeKind: "task",
      protocol: "chief_route",
    };
    // Keep local pulse events in localSceneEvents so the real hubSceneEvents stream stays untouched.
    untracked(() => {
      localSceneEvents.set([...localSceneEvents(), pulseEvent].slice(-50));
    });
  };

  const applyDirectAliasRoute = async (
    hub: SingleProcessHub,
    alias: string,
    actorId: string,
    exchangeId: string,
  ): Promise<void> => {
    hubDraft.set("");
    routeNotice.set({ kind: "direct", alias, actorId, seq: nextRouteNoticeSeq() });
    composerStatus.set(`已送达 @${alias}`);
    dispatchReceipt.set({ kind: "success", title: "已送达目标", text: `已送达 @${alias}，并已记录协作往来。` });
    recordExchangePulse(actorId, exchangeId, alias);
    await refreshSceneSnapshot(hub, isDisposed);
  };

  const sendAliasMessage = async (
    hub: SingleProcessHub,
    alias: string,
    text: string,
  ): Promise<boolean> => {
    const extensions = hub as unknown as SceneHubExtensions;
    const sendToAlias = extensions.sendToAlias;
    if (typeof sendToAlias !== "function") {
      const actor = sceneIr().actors.find(
        (item) => (item.alias ?? "").trim().replace(/^@+/, "").toLowerCase() === alias,
      );
      const steer = extensions.steerActor;
      if (actor === undefined || typeof steer !== "function") return false;
      try {
        const result = await steer.call(hub, actor.id, text);
        if (disposed || props.hub !== hub) return true;
        if (result.ok && result.value?.sent !== false) {
          await applyDirectAliasRoute(hub, alias, actor.id, `steer-${Date.now()}`);
        } else {
          setRouteFailure(alias, result.code ?? "UNKNOWN_ALIAS");
        }
      } catch {
        if (!disposed && props.hub === hub) composerStatus.set("发送未完成，请稍后重试");
      }
      return true;
    }
    try {
      const result: AliasRouteResult = await sendToAlias.call(hub, { alias, text } satisfies SendToAliasRequest);
      if (disposed || props.hub !== hub) return true;
      if (result.ok) {
        await applyDirectAliasRoute(hub, alias, result.value.actorId, result.value.exchangeId);
      } else {
        setRouteFailure(alias, result.code);
      }
    } catch {
      if (!disposed && props.hub === hub) composerStatus.set("发送未完成，请稍后重试");
    }
    return true;
  };

  const adoptAndSendAlias = async (alias: string): Promise<void> => {
    const hub = props.hub;
    if (hub === null) {
      composerStatus.set("当前未连接团队，无法认领外部终端。");
      return;
    }
    const extensions = hub as unknown as SceneHubExtensions;
    const adopt = extensions.adoptExternalActor;
    if (typeof adopt !== "function") {
      composerStatus.set("当前连接暂不支持认领外部终端。");
      return;
    }
    const actor = sceneIr().actors.find(
      (item) => (item.alias ?? "").trim().replace(/^@+/, "").toLowerCase() === alias,
    );
    const address = actor?.address ?? alias;
    const input: AdoptExternalActorInput = {
      address,
      alias,
      ...(actor?.duty !== undefined && actor.duty.trim() !== "" ? { duty: actor.duty } : {}),
    };
    try {
      const adopted = await adopt.call(hub, input);
      if (disposed || props.hub !== hub) return;
      if (!adopted.ok) {
        composerStatus.set(`@${alias} 认领未完成，请稍后重试。`);
        return;
      }
    } catch {
      if (!disposed && props.hub === hub) composerStatus.set(`@${alias} 认领未完成，请稍后重试。`);
      return;
    }
    const text = hubDraft().trim();
    if (typeof extensions.sendToAlias !== "function" || text === "") {
      composerStatus.set(`已认领 @${alias}，可以继续发送。`);
      await refreshSceneSnapshot(hub, isDisposed);
      return;
    }
    await sendAliasMessage(hub, alias, text);
  };

  const fillAssistantDraft = (text: string, status: string): void => {
    hubDraft.set(text);
    composerStatus.set(status);
    hubOpen.set(true);
    focusComposerSeq.set(focusComposerSeq() + 1);
  };

  const handleQuickChip = (chip: string): void => {
    if (chip !== "汇报当前产线状态" && chip !== "列出待拍板事项") {
      hubDraft.set(chip);
      return;
    }
    const nowMs = Date.now();
    localMsgSeq += 1;
    const reply = buildChiefQuickReply(chip === "汇报当前产线状态" ? "status" : "decisions", {
      pendingCards: pendingL2Cards(),
      alarms: alarms(),
      ir: sceneIr(),
      factories: factories().map((factory) => ({ id: factory.id, name: factory.name })),
    });
    localMessages.set([
      ...localMessages(),
      {
        id: `local-quick-u-${localMsgSeq}`,
        at: formatClockTime(nowMs),
        sortAtMs: nowMs,
        text: chip,
        factoryId: null,
        sender: "user",
      },
      {
        id: `local-quick-a-${localMsgSeq}`,
        at: formatClockTime(nowMs),
        sortAtMs: nowMs + 1,
        text: reply,
        factoryId: null,
        sender: "assistant",
        badge: "当前真实快照",
      },
    ]);
    hubOpen.set(true);
    composerStatus.set("已按当前真实场景数据直接回答");
  };

  const handleMentionActor = (alias: string): void => {
    const bare = routableMentionAlias(alias);
    if (bare === "") {
      const raw = alias.trim().replace(/^@+/, "");
      if (raw !== "") setRouteFailure(raw, "UNKNOWN_ALIAS");
      return;
    }
    fillAssistantDraft(formatMentionDraft(bare, "跟进"), `已填入 @${bare} 跟进指令，确认后发送`);
  };

  const handleQuickAtMention = (actorId: string): void => {
    const actor = sceneIr().actors.find((item) => item.id === actorId);
    const bare = routableMentionAlias(actor?.alias);
    if (bare === "") {
      setRouteFailure(actor?.title.trim() || actorId, "UNKNOWN_ALIAS");
      return;
    }
    fillAssistantDraft(formatMentionDraft(bare), `已填入 @${bare}，确认后发送`);
  };

  const changeHcLabelSync = async (enabled: boolean): Promise<void> => {
    const hub = props.hub;
    const setEnabled = hub ? (hub as unknown as SceneHubExtensions).setHcLabelSyncEnabled : undefined;
    if (hub === null || typeof setEnabled !== "function") {
      settingsNotice.set(HC_LABEL_SYNC_UNAVAILABLE_NOTICE);
      return;
    }
    settingsNotice.set(null);
    try {
      const applied = await setEnabled.call(hub, enabled);
      if (disposed || props.hub !== hub) return;
      hcLabelSyncEnabled.set(typeof applied === "boolean" ? applied : enabled);
    } catch {
      if (disposed || props.hub !== hub) return;
      settingsNotice.set("hc label 同步开关更新未完成，请稍后重试。");
    }
  };

  const handleUpdateActorIdentity = async (input: {
    readonly actorId: string;
    readonly alias: string;
    readonly duty: string;
    readonly factoryId?: string;
  }): Promise<void> => {
    const hub = props.hub;
    const upsert = hub ? (hub as unknown as SceneHubExtensions).upsertActorIdentity : undefined;
    if (hub === null || typeof upsert !== "function") {
      throw new Error("upsertActorIdentity unavailable");
    }
    const actor = sceneIr().actors.find((item) => item.id === input.actorId);
    const request = buildConsoleIdentityUpsertRequest(input, actor?.address);
    const result = await upsert.call(hub, request);
    if (disposed || props.hub !== hub) return;
    if (!result.ok) throw new Error(result.code ?? "upsert_failed");
    await loadSnapshot(hub, isDisposed);
  };

  const handleAdoptExternalActor = async (input: {
    readonly actorId: string;
    readonly address: string;
    readonly alias?: string;
    readonly duty?: string;
    readonly factoryId?: string;
  }): Promise<void> => {
    const hub = props.hub;
    const adopt = hub ? (hub as unknown as SceneHubExtensions).adoptExternalActor : undefined;
    if (hub === null || typeof adopt !== "function") {
      throw new Error("adoptExternalActor unavailable");
    }
    const request = buildConsoleAdoptExternalRequest(input);
    const result = await adopt.call(hub, request);
    if (disposed || props.hub !== hub) return;
    if (!result.ok) throw new Error(result.code ?? "adopt_failed");
    await loadSnapshot(hub, isDisposed);
  };

  const sendHubMessage = async (): Promise<void> => {
    const text = hubDraft().trim();
    if (text === "") return;
    const hub = props.hub;
    const targetFactoryId = selected()?.factoryId ?? factories()[0]?.id ?? null;
    const sendChief =
      hub !== null && typeof hub.sendChiefMessage === "function"
        ? hub.sendChiefMessage.bind(hub)
        : null;
    if (hub === null || (sendChief === null && targetFactoryId === null)) {
      localMsgSeq += 1;
      const nowMs = Date.now();
      localMessages.set([
        ...localMessages(),
        {
          id: `local-owner-${localMsgSeq}`,
          at: formatClockTime(nowMs),
          sortAtMs: nowMs,
          text,
          factoryId: null,
          sender: "user",
        },
        {
          id: `local-assistant-${localMsgSeq}`,
          at: formatClockTime(nowMs),
          sortAtMs: nowMs,
          text: "请先创建一个项目后，再下达指令。",
          factoryId: null,
          sender: "assistant",
        },
      ]);
      hubDraft.set("");
      composerStatus.set("尚未创建项目，消息仅保留在当前会话");
      return;
    }

    routeNotice.set(null);
    const aliasDirective: AliasMentionDirective | null = parseAliasMention(text);
    if (aliasDirective !== null) {
      const handled = await sendAliasMessage(hub, aliasDirective.alias, aliasDirective.text);
      if (handled) return;
    }

    lastDispatchAttempt.set({ text, targetFactoryId });

    if (sendChief !== null) {
      untracked(() => chiefTurnInFlight.set(true));
      try {
        const admission = await sendChief(text);
        if (disposed || props.hub !== hub) return;
        dispatchReceipt.set(formatDispatchReceipt(admission, undefined, assistantName()));
        if (admission.status === "admitted" || admission.status === "duplicate") {
          hubDraft.set("");
          composerStatus.set(`已提交给${assistantName()}`);
        } else {
          untracked(() => chiefTurnInFlight.set(false));
          composerStatus.set(
            refusalText(admission.status === "busy" ? "busy" : admission.reason, detailMode()),
          );
        }
        await loadSnapshot(hub, isDisposed);
      } catch {
        if (disposed || props.hub !== hub) return;
        untracked(() => chiefTurnInFlight.set(false));
        composerStatus.set("发送未完成，请稍后重试");
        dispatchReceipt.set(formatDispatchReceipt({ status: "failed" }, undefined, assistantName()));
      }
      return;
    }
    if (targetFactoryId === null) return;

    untracked(() => {
      const nextWorking = new Set(workingIds());
      nextWorking.add(targetFactoryId);
      workingIds.set(nextWorking);
      const nextDrafts = { ...streamingText() };
      delete nextDrafts[targetFactoryId];
      streamingText.set(nextDrafts);
      rebuild(nextWorking);
    });
    const clearWorking = (): void => {
      if (props.hub !== hub) return;
      untracked(() => {
        const nextWorking = new Set(workingIds());
        nextWorking.delete(targetFactoryId);
        workingIds.set(nextWorking);
        const nextDrafts = { ...streamingText() };
        delete nextDrafts[targetFactoryId];
        streamingText.set(nextDrafts);
        rebuild(nextWorking);
      });
    };

    try {
      const admission = await hub.sendMessage(targetFactoryId as FactoryId, text);
      if (disposed || props.hub !== hub) {
        return;
      }
      dispatchReceipt.set(formatDispatchReceipt(admission, undefined, assistantName()));
      if (admission.status === "admitted" || admission.status === "duplicate") {
        hubDraft.set("");
        composerStatus.set(`已提交给${assistantName()}`);
      } else {
        clearWorking();
        composerStatus.set(
          refusalText(admission.status === "busy" ? "busy" : admission.reason, detailMode()),
        );
      }
      await loadSnapshot(hub, isDisposed);
    } catch {
      if (disposed) return;
      clearWorking();
      if (props.hub !== hub) return;
      composerStatus.set("发送未完成，请稍后重试");
      dispatchReceipt.set(formatDispatchReceipt({ status: "failed" }, undefined, assistantName()));
    }
  };

  const activeStageRefusalNotice = (): SceneRefusalNoticeIR | null => {
    const notice = props.refusalNotice ?? readHubRefusalNotice(props.hub);
    if (notice === null) return null;
    if (dismissedStageRefusal() === notice || clearedStageRefusal() === notice) return null;
    return notice;
  };

  const retryLatestRefusal = async (): Promise<boolean> => {
    if (stageRefusalRetrying()) return false;
    const notice = activeStageRefusalNotice();
    if (notice === null || notice.retryable === false) return false;
    const last = lastDispatchAttempt();
    if (last === null || last.text.trim() === "") return false;
    const hub = props.hub;
    if (hub === null) return false;
    const failRetry = (): boolean => {
      if (!disposed && props.hub === hub) {
        stageRefusalRetryError.set({ notice, message: REFUSAL_RETRY_FAILED_COPY });
      }
      return false;
    };

    stageRefusalRetrying.set(true);
    stageRefusalRetryError.set(null);
    try {
      if (notice.promptDispatched === true) {
        // Already-dispatched prompt must not be re-injected via steer; refresh only and report not admitted.
        await loadSnapshot(hub, isDisposed);
        await refreshSceneSnapshot(hub, isDisposed);
        return failRetry();
      }

      const sendChief =
        typeof hub.sendChiefMessage === "function" ? hub.sendChiefMessage.bind(hub) : null;
      let admitted = false;
      if (sendChief !== null) {
        const admission = await sendChief(last.text);
        if (disposed || props.hub !== hub) return false;
        if (admission.status === "admitted" || admission.status === "duplicate") {
          admitted = true;
          hubDraft.set("");
          composerStatus.set(`已提交给${assistantName()}`);
        } else {
          composerStatus.set(
            refusalText(admission.status === "busy" ? "busy" : admission.reason, detailMode()),
          );
        }
      } else if (last.targetFactoryId !== null) {
        const admission = await hub.sendMessage(last.targetFactoryId as FactoryId, last.text);
        if (disposed || props.hub !== hub) return false;
        if (admission.status === "admitted" || admission.status === "duplicate") {
          admitted = true;
          hubDraft.set("");
          composerStatus.set(`已提交给${assistantName()}`);
        } else {
          composerStatus.set(
            refusalText(admission.status === "busy" ? "busy" : admission.reason, detailMode()),
          );
        }
      }
      if (!admitted) return failRetry();

      await loadSnapshot(hub, isDisposed);
      await refreshSceneSnapshot(hub, isDisposed);
      return true;
    } catch {
      composerStatus.set("发送未完成，请稍后重试");
      return failRetry();
    } finally {
      if (!disposed) stageRefusalRetrying.set(false);
    }
  };

  const retryStageRefusal = async (): Promise<void> => {
    const notice = activeStageRefusalNotice();
    if (notice === null || !(await retryLatestRefusal())) return;
    const hub = props.hub;
    if (hub === null) return;
    const clearLatest = (hub as unknown as SceneHubExtensions).clearLatestRefusal;
    if (typeof clearLatest === "function") clearLatest.call(hub);
    clearedStageRefusal.set(notice);
  };

  const cancelling = new Map<string, SingleProcessHub>();

  const cancelTurn = async (factoryId: string): Promise<void> => {
    const hub = props.hub;
    if (hub === null || cancelling.get(factoryId) === hub) return;
    cancelling.set(factoryId, hub);
    try {
      await hub.cancelTurn(factoryId as FactoryId);
    } catch {
      if (disposed || props.hub !== hub) return;
      composerStatus.set("停止生成失败，请稍后重试");
      return;
    } finally {
      if (cancelling.get(factoryId) === hub) cancelling.delete(factoryId);
    }
    if (disposed || props.hub !== hub) return;
    await loadSnapshot(hub, isDisposed);
    if (disposed || props.hub !== hub) return;
    if (conversations()[factoryId]?.turn.inFlight === true) {
      composerStatus.set("停止请求已发送，等待当前轮次结束");
      return;
    }
    untracked(() => {
      const nextWorking = new Set(workingIds());
      nextWorking.delete(factoryId);
      workingIds.set(nextWorking);
      const nextDrafts = { ...streamingText() };
      delete nextDrafts[factoryId];
      streamingText.set(nextDrafts);
      rebuild(nextWorking);
    });
  };

  const cancelChiefTurn = async (): Promise<void> => {
    const hub = props.hub;
    if (hub === null || typeof hub.cancelChiefTurn !== "function") return;
    try {
      await hub.cancelChiefTurn();
    } catch {
      if (disposed || props.hub !== hub) return;
      composerStatus.set("停止生成失败，请稍后重试");
      return;
    }
    if (disposed || props.hub !== hub) return;
    await loadSnapshot(hub, isDisposed);
    if (disposed || props.hub !== hub) return;
    if (chiefTurnInFlight()) {
      composerStatus.set("停止请求已发送，等待当前轮次结束");
      return;
    }
    untracked(() => chiefTurnInFlight.set(false));
  };

  const activeCancelHandler = (): (() => void) | undefined => {
    const hub = props.hub;
    if (chiefTurnInFlight() && hub !== null && typeof hub.cancelChiefTurn === "function") {
      return () => void cancelChiefTurn();
    }
    const factoryId = selected()?.factoryId;
    if (factoryId === undefined || !isAnyFactoryWorking()) return undefined;
    return () => void cancelTurn(factoryId);
  };

  const createNewFactory = async (): Promise<void> => {
    const hub = props.hub;
    const name = newName().trim();
    if (name === "") return;
    if (hub === null) {
      createFailed.set(true);
      return;
    }
    const created = await hub.createFactory(name);
    if (disposed || props.hub !== hub) return;
    if (created === null) {
      createFailed.set(true);
      return;
    }
    gateSources.set(
      appendGateEvent(gateSources(), {
        type: "factory.created",
        factoryId: created.id,
        name: created.name,
        at: formatClockTime(Date.now()),
      }),
    );
    await loadSnapshot(hub, isDisposed);
    if (disposed || props.hub !== hub) return;
    foreman.set(selectFactory(foreman(), created.id));
    newName.set("");
    creating.set(false);
    createFailed.set(false);
    activeView.set("canvas");
  };

  const updateRoleCard = (
    id: RoleCardId,
    patch: Partial<Pick<RoleCardConfig, "harness" | "model">>,
  ): void => {
    const prev = templateSnapshot();
    templateSnapshot.set({
      ...prev,
      dirtyCount: prev.dirtyCount + 1,
      roleCards: prev.roleCards.map((card) =>
        card.id === id ? { ...card, ...patch } : card,
      ),
    });
    templateSaveNotice.set(null);
  };

  const updateLeafRole = (
    role: CanonicalLeafRoleId,
    patch: Partial<Pick<LeafRoleOverride, "mode" | "harness" | "model">>,
  ): void => {
    const prev = templateSnapshot();
    templateSnapshot.set({
      ...prev,
      dirtyCount: prev.dirtyCount + 1,
      leafRoles: prev.leafRoles.map((item) =>
        item.role === role ? { ...item, ...patch } : item,
      ),
    });
    templateSaveNotice.set(null);
  };

  const saveTemplates = async (): Promise<void> => {
    const hub = props.hub;
    const current = templateSnapshot();
    const res = await activePorts().templates.save(current);
    if (disposed || props.hub !== hub) return;
    templateSaveNotice.set(res.message);
    if (res.ok) {
      const saved = { ...current, dirtyCount: 0 };
      savedTemplateSnapshot.set(saved);
      const latest = templateSnapshot();
      if (latest === current) {
        templateSnapshot.set(saved);
      } else {
        templateSnapshot.set({
          ...latest,
          dirtyCount: Math.max(0, latest.dirtyCount - current.dirtyCount),
        });
      }
    }
  };

  const discardTemplateChanges = (): void => {
    const saved = savedTemplateSnapshot();
    if (saved === null) return;
    templateSnapshot.set({ ...saved, dirtyCount: 0 });
    templateSaveNotice.set(null);
  };

  const openMStarViewDeepLink = async (input: {
    readonly factoryId: string;
    readonly nodeId: string;
    readonly label: string;
    readonly bundleId?: string;
    readonly deeplinkPath?: string;
    readonly planId?: string;
    readonly file?: string;
    readonly repoHandle?: string;
  }): Promise<void> => {
    const res = await activePorts().mstarView.open({
      factoryId: input.factoryId,
      nodeId: input.nodeId,
      label: input.label,
      ...(input.bundleId !== undefined ? { bundleId: input.bundleId } : {}),
      ...(input.deeplinkPath !== undefined ? { deeplinkPath: input.deeplinkPath } : {}),
      ...(input.planId !== undefined ? { planId: input.planId } : {}),
      ...(input.file !== undefined ? { file: input.file } : {}),
      ...(input.repoHandle !== undefined ? { repoHandle: input.repoHandle } : {}),
    });
    if (disposed) return;
    if (!res.ok || res.url === undefined || res.url.trim() === "") {
      inspectorActionNotice.set(res.message);
      return;
    }
    const openPort = activePorts().openUrl;
    if (openPort === undefined) {
      inspectorActionNotice.set("已获取预览地址，但外部链接打开出口尚未接入，链接未打开。");
      return;
    }
    try {
      const opened = await openPort.open(res.url);
      if (disposed) return;
      inspectorActionNotice.set(opened.message);
      if (drawerMode() === null) composerStatus.set(opened.message);
    } catch {
      if (disposed) return;
      inspectorActionNotice.set("打开外部链接时发生异常，链接未打开。");
    }
  };

  const handleTakeoverHerdr = async (
    address: string,
    factoryId: string,
    nodeId: string,
  ): Promise<void> => {
    const res = await activePorts().herdr.focus({ factoryId, nodeId, address });
    if (disposed) return;
    inspectorActionNotice.set(res.message);
    if (!res.ok) {
      if (activeView() !== "canvas" || drawerMode() === null) composerStatus.set(res.message);
      return;
    }
    const matched = untracked(
      () =>
        allNodes().find((node) => node.id === nodeId) ??
        (nodeId === "" ? allNodes().find((node) => node.addr === address) : undefined),
    );
    const actorId =
      matched?.id ?? (nodeId !== "" ? nodeId : `${factoryId}:${address}`);
    const keys = actorTakeoverKeys({ id: actorId, address, factoryId });
    const prevTakingOver = untracked(() => takingOverByActorId());
    untracked(() => {
      const next = { ...prevTakingOver };
      for (const key of keys) next[key] = true;
      takingOverByActorId.set(next);
    });
    const rollBackTakeover = () => {
      const next = { ...takingOverByActorId() };
      for (const key of keys) {
        if (prevTakingOver[key] === undefined) delete next[key];
        else next[key] = prevTakingOver[key];
      }
      takingOverByActorId.set(next);
    };
    const hub = props.hub;
    const setTakingOver = hub
      ? (hub as unknown as SceneHubExtensions).setTakingOver
      : undefined;
    if (hub !== null && typeof setTakingOver === "function") {
      try {
        const res = await setTakingOver.call(hub, actorId, true);
        if (disposed) return;
        if (!res.ok) {
          rollBackTakeover();
          const message = "接管状态未获同步确认，已恢复团队自动处理。";
          inspectorActionNotice.set(message);
          composerStatus.set(message);
          return;
        }
      } catch {
        if (disposed) return;
        rollBackTakeover();
        const message = "接管同步发生异常，已恢复团队自动处理，请稍后重试。";
        inspectorActionNotice.set(message);
        composerStatus.set(message);
        return;
      }
    }
    if (disposed) return;
    if (hub !== null) {
      const refreshed = await refreshSceneSnapshot(hub, () => disposed);
      if (disposed) return;
      if (refreshed && snapshotReflectsActorTakingOver(actorId, keys, true)) {
        const next = { ...takingOverByActorId() };
        for (const key of keys) delete next[key];
        takingOverByActorId.set(next);
      }
    }
    pendingHandbackConfirm.set(
      pendingHandbackConfirm().filter((entry) => entry.actorId !== actorId),
    );
    petCue.set({ kind: "taking_over", label: PET_CUE_LABELS.taking_over });
    if (drawerMode() === null || activeView() !== "canvas") {
      composerStatus.set(`${res.message} 你正在亲自处理，自动推进已暂停。`);
    }
  };

  const performHandBack = async (actorId: string): Promise<void> => {
    const hub = props.hub;
    const setTakingOver = hub
      ? (hub as unknown as SceneHubExtensions).setTakingOver
      : undefined;
    if (hub !== null && typeof setTakingOver === "function") {
      try {
        const res = await setTakingOver.call(hub, actorId, false);
        if (disposed) return;
        if (!res.ok) {
          inspectorActionNotice.set("暂时无法交还给团队，本地接管状态保持不变。");
          composerStatus.set("暂时无法交还给团队，请稍后重试。");
          return;
        }
      } catch {
        if (disposed) return;
        inspectorActionNotice.set("交还给团队时发生异常，请稍后重试。");
        return;
      }
    }
    if (disposed) return;
    const keys = new Set<string>([actorId]);
    untracked(() => {
      const irActor = sceneIr().actors.find((item) => item.id === actorId);
      if (irActor !== undefined) {
        for (const key of actorTakeoverKeys(irActor)) keys.add(key);
      }
      const managed = allNodes().find((item) => item.id === actorId);
      if (managed !== undefined) {
        for (const key of actorTakeoverKeys({ id: managed.id, address: managed.addr, factoryId: managed.factoryId })) {
          keys.add(key);
        }
      }
      const external = externalInspectedNode();
      if (external !== null && external.id === actorId) {
        for (const key of actorTakeoverKeys({ id: external.id, address: external.addr, factoryId: external.factoryId })) {
          keys.add(key);
        }
      }
    });
    const hasSnapshotProvider =
      hub !== null && typeof (hub as unknown as SceneHubExtensions).getSceneSnapshot === "function";
    let cleared = !hasSnapshotProvider;
    if (hasSnapshotProvider && hub !== null) {
      const refreshed = await refreshSceneSnapshot(hub, () => disposed);
      if (disposed) return;
      cleared = refreshed && snapshotReflectsActorTakingOver(actorId, keys, false);
    }
    if (cleared) {
      const next = { ...takingOverByActorId() };
      for (const key of keys) delete next[key];
      takingOverByActorId.set(next);
      pendingHandbackConfirm.set(
        pendingHandbackConfirm().filter((entry) => entry.actorId !== actorId),
      );
      petCue.set({ kind: "idle", label: PET_CUE_LABELS.idle });
      inspectorActionNotice.set("已交还给团队继续处理。");
      composerStatus.set("已交还给团队继续处理。");
    } else {
      pendingHandbackConfirm.set([
        ...pendingHandbackConfirm().filter((entry) => entry.actorId !== actorId),
        { actorId, keys: [...keys] },
      ]);
      inspectorActionNotice.set("交还请求已发送，等待场景刷新确认。");
      composerStatus.set("交还请求已发送，等待场景刷新确认。");
    }
  };

  const handleAdoptPreview = async (sourceFactoryId: string): Promise<void> => {
    const targetFactoryId = untracked(() => inspectedMind()?.factoryId ?? selectedMindFactoryId());
    if (targetFactoryId === null || targetFactoryId === "") {
      inspectorActionNotice.set("请先选择目标项目，再预览可同步的经验。");
      return;
    }
    const port = activePorts().mindcore;
    if (typeof port.adoptPreview !== "function") {
      inspectorActionNotice.set("跨项目经验预览接口尚未接入。");
      return;
    }
    const res = await port.adoptPreview(targetFactoryId, sourceFactoryId);
    if (disposed) return;
    inspectorActionNotice.set(res.message);
    adoptPreviewState.set(res.ok ? (res.preview ?? null) : null);
  };

  const handleAdoptItem = async (item: {
    readonly recordId?: string;
    readonly entryId?: string;
  }): Promise<void> => {
    const targetFactoryId = untracked(() => inspectedMind()?.factoryId ?? selectedMindFactoryId());
    const preview = adoptPreviewState();
    if (targetFactoryId === null || preview === null) {
      inspectorActionNotice.set("请先预览来源项目的经验，再选择要采纳的条目。");
      return;
    }
    const port = activePorts().mindcore;
    if (typeof port.adopt !== "function") {
      inspectorActionNotice.set("跨项目经验采纳接口尚未接入。");
      return;
    }
    const res = await port.adopt(targetFactoryId, preview.sourceMindId, item);
    if (disposed) return;
    inspectorActionNotice.set(res.message);
  };

  const handleReviewCandidate = async (
    factoryId: string,
    candidateId: string,
    action: "promote" | "drop",
  ): Promise<void> => {
    const hub = props.hub;
    const res = await activePorts().mindcore.review(factoryId, candidateId, action);
    if (disposed || props.hub !== hub) return;
    inspectorActionNotice.set(res.message);
    if (res.snapshot !== null && (res.ok || mindsByFactory()[factoryId] === undefined)) {
      mindsByFactory.set({ ...mindsByFactory(), [factoryId]: res.snapshot });
    }
    if (hub !== null) await loadSnapshot(hub, isDisposed);
  };

  const handleAbsorbAll = async (factoryId: string): Promise<void> => {
    const hub = props.hub;
    const res = await activePorts().mindcore.absorbAll(factoryId);
    if (disposed || props.hub !== hub) return;
    inspectorActionNotice.set(res.message);
    if (res.snapshot !== null) {
      mindsByFactory.set({ ...mindsByFactory(), [factoryId]: res.snapshot });
    }
    if (hub !== null) await loadSnapshot(hub, isDisposed);
  };

  const handleSyncMemoryItem = async (
    item: MemoryPanelItem,
    targetScopeId: string,
  ): Promise<void> => {
    const res = await syncKeptMemoryItem(
      activePorts().mindcore,
      item.scopeId,
      item.text,
      targetScopeId,
    );
    if (disposed) return;
    inspectorActionNotice.set(res.message);
    if (res.ok && props.hub !== null) {
      await loadSnapshot(props.hub, isDisposed);
    }
  };

  const refreshPinnedSurfaces = (hub: SingleProcessHub): void => {
    if (typeof hub.listCanvasSurfaces !== "function") return;
    try {
      const records = hub.listCanvasSurfaces({ pinnedOnly: true });
      pinnedSurfaces.set(hydratePinnedCanvasSurfaces(records));
    } catch {
      // Keep existing signal value on transient read error.
    }
  };

  const handlePinSurface = (surfaceId: string, nextPinned: boolean): void => {
    const hub = props.hub;
    if (hub === null || typeof hub.pinCanvasSurface !== "function") {
      composerStatus.set("持久化存储未挂载，暂无法固定画板。");
      return;
    }
    if (nextPinned) {
      const surface = dynamicSurfaces().find((item) => item.surfaceId === surfaceId);
      if (surface === undefined) {
        composerStatus.set("未找到待固定的动态画板。");
        return;
      }
      const title =
        surface.outcome.kind === "board" ? surface.outcome.title : "动态画板";
      const res = hub.pinCanvasSurface({
        surfaceId,
        title,
        dsl: surface.outcome.dsl,
        pinned: true,
        source: "assistant",
        createdBy: assistantName(),
      });
      if (!res.ok) {
        composerStatus.set(`固定画板失败：${res.message}`);
        return;
      }
      dismissedSurfaceIds.set(
        dismissedSurfaceIds().filter((id) => id !== surfaceId),
      );
      if (typeof hub.listCanvasSurfaces === "function") {
        refreshPinnedSurfaces(hub);
      } else {
        const nextItem: OpenUISurfaceItem = { ...surface, pinned: true, streaming: false };
        pinnedSurfaces.set([
          nextItem,
          ...pinnedSurfaces().filter((item) => item.surfaceId !== surfaceId),
        ]);
      }
      composerStatus.set("已固定画板至本地持久化列表");
      return;
    }
    if (typeof hub.setCanvasSurfacePinned === "function") {
      const res = hub.setCanvasSurfacePinned(surfaceId, false);
      if (!res.ok) {
        composerStatus.set(`取消固定失败：${res.message}`);
        return;
      }
      refreshPinnedSurfaces(hub);
    } else {
      pinnedSurfaces.set(
        pinnedSurfaces().filter((item) => item.surfaceId !== surfaceId),
      );
    }
    composerStatus.set("已取消固定画板");
  };

  const handleDismissSurface = (surfaceId: string): void => {
    const prevDismissed = dismissedSurfaceIds();
    if (!prevDismissed.includes(surfaceId)) {
      dismissedSurfaceIds.set([...prevDismissed, surfaceId]);
    }
    const wasPinned = pinnedSurfaces().some((item) => item.surfaceId === surfaceId);
    if (wasPinned) {
      props.hub?.dismissCanvasSurface?.(surfaceId);
      pinnedSurfaces.set(
        pinnedSurfaces().filter((item) => item.surfaceId !== surfaceId),
      );
    }
    composerStatus.set("已收起动态画板");
  };

  const handleJumpSurface = (_surfaceId: string): void => {
    activeView.set("canvas");
    if (isNarrow()) {
      hubOpen.set(false);
    }
  };

  const findCanvasNodeById = (
    nodeId: string,
    factoryId?: string,
  ): CanvasNodeItem | null => {
    for (const cluster of clusters()) {
      if (factoryId !== undefined && cluster.id !== factoryId) continue;
      for (const lane of cluster.lanes) {
        if (lane.orche.id === nodeId) return lane.orche;
        const found = lane.workers.find((worker) => worker.id === nodeId);
        if (found !== undefined) return found;
      }
    }
    return null;
  };

  const handleOpenUIAction = (
    action: SafeOpenUIAction,
    meta: OpenUIActionMeta,
  ): void => {
    const hub = props.hub;
    switch (action.action) {
      case "decide_l2": {
        if (action.navigationOnly === true) {
          if (meta.originComponent !== "ActionBar") {
            const msg = "已拒绝未确认或非 DecisionCard 发起的 L2 决策动作。";
            composerStatus.set(msg);
            inspectorActionNotice.set(msg);
            return;
          }
          const targetCardId =
            typeof action.params.cardId === "string" && action.params.cardId.length > 0
              ? action.params.cardId
              : undefined;
          jumpToL2(targetCardId);
          return;
        }
        if (
          meta.originComponent !== "DecisionCard" ||
          meta.humanConfirmed !== true ||
          meta.source !== "owner_click" ||
          typeof meta.decisionOptionId !== "string" ||
          meta.decisionOptionId.length === 0
        ) {
          const msg = "已拒绝未确认或非 DecisionCard 发起的 L2 决策动作。";
          composerStatus.set(msg);
          inspectorActionNotice.set(msg);
          return;
        }
        const chosenOptionId = meta.decisionOptionId;
        const cardId =
          meta.decisionCardId ??
          (typeof action.params.cardId === "string"
            ? action.params.cardId
            : undefined);
        const matchingCard =
          cardId !== undefined
            ? l2Cards().find((item) => item.id === cardId)
            : undefined;
        if (matchingCard === undefined) {
          const msg = "未找到对应的实时 L2 待拍板卡片，已拒绝执行决策。";
          composerStatus.set(msg);
          inspectorActionNotice.set(msg);
          return;
        }
        if (matchingCard.factoryId === "global") {
          const msg = "全局告警请通过顶部告警条或 L2 卡片确认。";
          composerStatus.set(msg);
          inspectorActionNotice.set(msg);
          return;
        }
        if (!matchingCard.options.some((opt) => opt.id === chosenOptionId)) {
          const msg = "所选决策选项不在权威 L2 卡片选项列表中，已拒绝执行。";
          composerStatus.set(msg);
          inspectorActionNotice.set(msg);
          return;
        }
        if (hub === null) {
          composerStatus.set("当前未连接团队，无法记录拍板。");
          return;
        }

        void confirmL2WithOption(matchingCard.id, chosenOptionId);
        return;
      }

      case "open_mstar_view": {
        const factoryId =
          typeof action.params.factoryId === "string"
            ? action.params.factoryId
            : selected()?.factoryId ?? factories()[0]?.id ?? "";
        const nodeId =
          typeof action.params.nodeId === "string"
            ? action.params.nodeId
            : factoryId;
        const explicitBundleId =
          typeof action.params.bundleId === "string" && action.params.bundleId.trim() !== ""
            ? action.params.bundleId.trim()
            : typeof action.params.bundle === "string" && action.params.bundle.trim() !== ""
              ? action.params.bundle.trim()
              : undefined;
        const explicitDeeplinkPath =
          typeof action.params.deeplinkPath === "string" && action.params.deeplinkPath.trim() !== ""
            ? action.params.deeplinkPath.trim()
            : typeof action.params.path === "string" && action.params.path.trim() !== ""
              ? action.params.path.trim()
              : undefined;
        const explicitLabel =
          typeof action.params.label === "string" ? action.params.label : undefined;
        const explicitPlanId =
          typeof action.params.planId === "string" ? action.params.planId : undefined;
        const matchedNode = findCanvasNodeById(nodeId, factoryId || undefined);
        if (matchedNode !== null) {
          void handleOpenMStarView(matchedNode, {
            ...(explicitBundleId !== undefined ? { bundleId: explicitBundleId } : {}),
            ...(explicitDeeplinkPath !== undefined ? { deeplinkPath: explicitDeeplinkPath } : {}),
            ...(explicitLabel !== undefined ? { label: explicitLabel } : {}),
            ...(explicitPlanId !== undefined ? { planId: explicitPlanId } : {}),
          })
            .then(() => {
              if (disposed || props.hub !== hub) return;
              if (inspectorActionNotice() !== null) {
                composerStatus.set(inspectorActionNotice()!);
              }
            })
            .catch(() => {
              if (disposed || props.hub !== hub) return;
              composerStatus.set("打开 MStar View 失败，请稍后重试。");
            });
          return;
        }
        void activePorts()
          .mstarView.open({
            factoryId,
            nodeId,
            ...(explicitLabel !== undefined ? { label: explicitLabel } : {}),
            ...(explicitPlanId !== undefined ? { planId: explicitPlanId } : {}),
            ...(explicitBundleId !== undefined ? { bundleId: explicitBundleId } : {}),
            ...(explicitDeeplinkPath !== undefined ? { deeplinkPath: explicitDeeplinkPath } : {}),
          })
          .then((res) => {
            if (disposed || props.hub !== hub) return;
            inspectorActionNotice.set(res.message);
            composerStatus.set(res.message);
          })
          .catch(() => {
            if (disposed || props.hub !== hub) return;
            composerStatus.set("打开 MStar View 失败，请稍后重试。");
          });
        return;
      }

      case "focus_herdr": {
        const factoryId =
          typeof action.params.factoryId === "string"
            ? action.params.factoryId
            : selected()?.factoryId ?? factories()[0]?.id ?? "";
        const nodeId =
          typeof action.params.nodeId === "string"
            ? action.params.nodeId
            : factoryId;
        const matchedNode = findCanvasNodeById(nodeId, factoryId || undefined);
        const address =
          typeof action.params.address === "string" && action.params.address.trim().length > 0
            ? action.params.address.trim()
            : matchedNode?.addr ?? nodeId;
        void handleTakeoverHerdr(address, factoryId, nodeId)
          .then(() => {
            if (disposed || props.hub !== hub) return;
            if (inspectorActionNotice() !== null) {
              composerStatus.set(inspectorActionNotice()!);
            }
          })
          .catch(() => {
            if (disposed || props.hub !== hub) return;
            composerStatus.set("聚焦 Herdr 失败，请稍后重试。");
          });
        return;
      }

      case "inspect_mind": {
        const factoryId =
          typeof action.params.factoryId === "string"
            ? action.params.factoryId
            : selected()?.factoryId ?? factories()[0]?.id ?? null;
        if (factoryId !== null) {
          openInspector(factoryId, "mind");
        } else {
          composerStatus.set("当前暂无可检查的项目心智节点。");
        }
        return;
      }

      case "pin_board": {
        handlePinSurface(meta.surfaceId, true);
        return;
      }

      case "dismiss_board": {
        handleDismissSurface(meta.surfaceId);
        return;
      }

      case "@ToAssistant": {
        const promptText =
          typeof action.params.message === "string"
            ? action.params.message.trim()
            : "";
        if (promptText.length > 0) {
          hubDraft.set(promptText);
        }
        hubOpen.set(true);
        composerStatus.set("已填入助手输入框，确认后发送");
        return;
      }
    }
  };

  const allNodes = (): readonly CanvasNodeItem[] => {
    const nodes: CanvasNodeItem[] = [];
    for (const cluster of clusters()) {
      for (const lane of cluster.lanes) {
        nodes.push(lane.orche, ...lane.workers);
      }
    }
    return nodes;
  };

  const findNodeForActor = (actorId: string): CanvasNodeItem | null => {
    const nodes = allNodes();
    const direct = nodes.find((node) => node.id === actorId || node.addr === actorId);
    if (direct !== undefined) return direct;
    const actor = sceneIr().actors.find((item) => item.id === actorId);
    if (actor !== undefined) {
      const byAddr = nodes.find(
        (node) => node.addr === actor.address || actor.address.endsWith(`/${node.addr}`),
      );
      if (byAddr !== undefined) return byAddr;
    }
    return null;
  };

  const handleScenePreview = (url: string): void => {
    const openPort = activePorts().openUrl;
    if (openPort === undefined) {
      composerStatus.set("在线预览出口尚未接入，请稍后重试。");
      return;
    }
    void openPort
      .open(url)
      .then((res) => {
        if (disposed) return;
        composerStatus.set(res.message);
        if (drawerMode() !== null) inspectorActionNotice.set(res.message);
      })
      .catch(() => {
        if (!disposed) composerStatus.set("打开在线预览失败，请稍后重试。");
      });
  };

  const handleOpenMStarView = async (
    node: CanvasNodeItem,
    overrides?: {
      readonly bundleId?: string;
      readonly deeplinkPath?: string;
      readonly planId?: string;
      readonly label?: string;
    },
  ): Promise<void> => {
    const nodeExtras = node as CanvasNodeItem & {
      readonly bundleId?: string;
      readonly deeplinkPath?: string;
    };
    const matchedActor = sceneIr().actors.find(
      (item) => item.id === node.id || (node.addr !== "" && item.address === node.addr),
    );
    const matchedCard =
      node.l2CardId !== null ? l2Cards().find((item) => item.id === node.l2CardId) : undefined;
    const bundleId =
      overrides?.bundleId ??
      (typeof nodeExtras.bundleId === "string" && nodeExtras.bundleId.trim() !== ""
        ? nodeExtras.bundleId.trim()
        : undefined) ??
      matchedActor?.bundleId ??
      matchedCard?.bundle;
    const deeplinkPath =
      overrides?.deeplinkPath ??
      (typeof nodeExtras.deeplinkPath === "string" && nodeExtras.deeplinkPath.trim() !== ""
        ? nodeExtras.deeplinkPath.trim()
        : undefined);
    await openMStarViewDeepLink({
      factoryId: node.factoryId,
      nodeId: node.id,
      label: overrides?.label ?? node.mstarViewLabel ?? node.title,
      ...(bundleId !== undefined ? { bundleId } : {}),
      ...(deeplinkPath !== undefined ? { deeplinkPath } : {}),
      ...(overrides?.planId !== undefined ? { planId: overrides.planId } : {}),
    });
  };

  const handleOpenPrDeepLink = (input: {
    readonly factoryId: string;
    readonly nodeId: string;
    readonly label: string;
    readonly prRef: string;
    readonly previewUrl?: string;
    readonly bundleId?: string;
    readonly deeplinkPath?: string;
  }): void => {
    const directUrl = selectPrDirectUrl(input.prRef, input.previewUrl);
    if (directUrl !== null) {
      handleScenePreview(directUrl);
      return;
    }
    void openMStarViewDeepLink({
      factoryId: input.factoryId || "hub",
      nodeId: input.nodeId,
      label: input.label,
      ...(input.bundleId !== undefined ? { bundleId: input.bundleId } : {}),
      ...(input.deeplinkPath !== undefined ? { deeplinkPath: input.deeplinkPath } : {}),
    });
  };

  const handleSceneTakeOver = (actorId: string): void => {
    const actor = sceneIr().actors.find((item) => item.id === actorId);
    if (actor !== undefined && actor.kind === "external_hc") {
      void handleTakeoverHerdr(actor.address, actor.factoryId || actor.machineId, actor.id);
      return;
    }
    const node = findNodeForActor(actorId);
    if (node !== null) {
      void handleTakeoverHerdr(node.addr, node.factoryId, node.id);
      return;
    }
    if (actor !== undefined) {
      void handleTakeoverHerdr(actor.address, actor.factoryId || actor.machineId, actor.id);
    }
  };

  const handleSceneHandBack = (actorId: string): void => {
    void performHandBack(actorId);
  };

  const attentionSummary = () => sceneAttentionSummary(scopedSceneIr());

  const handleAttentionLocate = (): void => {
    activeView.set("canvas");
    const summary = attentionSummary();
    if (summary.count === 0) {
      composerStatus.set("当前无待处理事项。");
      return;
    }
    const next = !consoleFocusAttention();
    consoleFocusAttention.set(next);
    if (next) {
      subCanvasActorId.set(null);
      if (isNarrow()) hubOpen.set(true);
    }
  };

  const handleAttentionDrill = (): void => {
    const targetId = attentionSummary().drillTargetId;
    if (targetId === null) return;
    activeView.set("canvas");
    drawerMode.set(null);
    externalInspectedNode.set(null);
    selectedExchangePair.set(null);
    consoleFocusAttention.set(false);
    subCanvasActorId.set(targetId);
  };

  const resolveActorDrawerTarget = (
    actorId: string,
  ): { readonly node: CanvasNodeItem; readonly actor: SceneActorIR | null; readonly external: boolean } | null => {
    const actor = sceneIr().actors.find((item) => item.id === actorId || item.address === actorId) ?? null;
    const managed = findNodeForActor(actorId);
    if (managed !== null) return { node: managed, actor, external: false };
    if (actor !== null) return { node: synthesizeNodeFromActor(actor), actor, external: true };
    return null;
  };

  const handleSelectExchange = (pair: SceneExchangePairIR): void => {
    const actors = sceneIr().actors;
    const subOwnerId = subCanvasActorId();
    const pairInSubCanvas =
      subOwnerId !== null &&
      (pair.actorAId === subOwnerId ||
        pair.actorBId === subOwnerId ||
        subCanvasRootActorId(pair.actorAId, actors) === subOwnerId ||
        subCanvasRootActorId(pair.actorBId, actors) === subOwnerId);
    const ownerTarget = pairInSubCanvas && subOwnerId !== null ? resolveActorDrawerTarget(subOwnerId) : null;
    const target =
      ownerTarget ?? resolveActorDrawerTarget(pair.actorAId) ?? resolveActorDrawerTarget(pair.actorBId);
    if (target === null) return;
    externalInspectedNode.set(target.external ? target.node : null);
    selectedNodeId.set(target.node.id);
    selectedMindFactoryId.set(target.actor?.factoryId ?? null);
    inspectorMode.set("brief");
    inspectorActionNotice.set(null);
    drawerTab.set("collab");
    drawerContextActorId.set(ownerTarget !== null ? subOwnerId : null);
    selectedExchangePair.set(pair);
    drawerMode.set("node");
    activeView.set("canvas");
    if (isNarrow()) hubOpen.set(false);
  };

  const openActorSubCanvas = (actorId: string): void => {
    const rootId = subCanvasRootActorId(actorId, sceneIr().actors);
    if (rootId === null) return;
    externalInspectedNode.set(null);
    drawerMode.set(null);
    selectedExchangePair.set(null);
    activeView.set("canvas");
    consoleFocusAttention.set(false);
    subCanvasActorId.set(rootId);
  };

  const sceneActions = (): SceneRenderActions => ({
    onSelectActor: (actorId) => {
      const actor = sceneIr().actors.find((item) => item.id === actorId);
      if (actor !== undefined && actor.kind === "external_hc") {
        openExternalActorInspector(actor);
        return;
      }
      const node = findNodeForActor(actorId);
      if (node !== null) {
        openInspector(node.id, "brief");
        return;
      }
      if (actor !== undefined) openExternalActorInspector(actor);
    },
    onSelectDecision: (decisionId) => jumpToL2(decisionId),
    onSelectMemory: (factoryId) => openInspector(factoryId, "mind"),
    onOpenPreview: handleScenePreview,
    onOpenPrLink: (factoryId, prRef, previewUrl) => {
      const actor = sceneIr().actors.find((item) => item.prRef === prRef);
      handleOpenPrDeepLink({
        factoryId: factoryId || inspectedNode()?.factoryId || "hub",
        nodeId: prRef,
        label: prRef,
        prRef,
        ...(previewUrl !== undefined ? { previewUrl } : {}),
        ...(actor?.bundleId !== undefined ? { bundleId: actor.bundleId } : {}),
      });
    },
    onTakeOver: handleSceneTakeOver,
    onHandBack: handleSceneHandBack,
    onJumpDecision: (decisionId) => jumpToL2(decisionId),
    onSelectExchange: handleSelectExchange,
    subCanvasActorId: subCanvasActorId(),
    onEnterSubCanvas: (actorId) => {
      subCanvasActorId.set(actorId);
    },
    onExitSubCanvas: () => {
      subCanvasActorId.set(null);
    },
    focusAttention: consoleFocusAttention(),
    onFocusAttentionChange: (enabled) => consoleFocusAttention.set(enabled),
    onCollabFlowChange: (enabled) => collabFlowEnabled.set(enabled),
    onReduceMotionChange: (enabled) => reduceMotionEnabled.set(enabled),
    onQuickAtMention: handleQuickAtMention,
  });

  const projectScopeLabel = (): string => {
    const scope = projectScope();
    if (scope === "all") return factories().length === 0 ? "暂无项目" : "全部项目";
    return factories().find((factory) => factory.id === scope)?.name ?? scope;
  };

  const selectProjectScope = (factoryId: string | null): void => {
    projectScope.set(factoryId ?? "all");
    projectMenuOpen.set(false);
    subCanvasActorId.set(null);
    consoleFocusAttention.set(false);
    drawerMode.set(null);
    if (factoryId === null) {
      foreman.set({ ...foreman(), selectedFactoryId: null });
    } else {
      foreman.set(selectFactory(foreman(), factoryId));
    }
  };

  const selectModuleView = (view: ConsoleViewId): void => {
    activeView.set(view);
    petPopoverOpen.set(false);
    if (isNarrow()) hubOpen.set(false);
  };

  const renderAttentionControls = () => {
    const summary = attentionSummary();
    if (summary.count === 0) return null;
    const focused = consoleFocusAttention();
    return (
      <>
        <Button
          testID="attention-locate"
          accessibilityLabel={attentionLocateLabel(summary.count)}
          accessibilityState={{ selected: focused, pressed: focused }}
          onPress={handleAttentionLocate}
          class={`min-h-7 flex-1 items-center justify-start rounded-(--radius-full) border px-2.5 py-0.5 ${FOCUS_RING} ${
            focused ? "border-warn bg-surface" : "border-edge bg-surface"
          }`}
        >
          <Text
            class={`text-(length:--text-label) font-semibold ${
              focused ? "text-warn" : "text-ink-dim"
            }`}
          >
            {attentionLocateLabel(summary.count)}
          </Text>
        </Button>
        {summary.drillTargetId !== null && subCanvasActorId() === null ? (
          <Button
            testID="attention-drill"
            onPress={handleAttentionDrill}
            class={`min-h-7 shrink-0 flex-row items-center justify-center gap-1 rounded-(--radius-full) border border-edge-strong bg-surface px-2.5 py-0.5 ${FOCUS_RING}`}
          >
            <Text class="text-(length:--text-label) font-semibold text-accent">深入子画布 </Text>
            <DecorativeGlyph glyph="↗" class="text-(length:--text-label) font-semibold text-accent" />
          </Button>
        ) : null}
      </>
    );
  };

  const assistantConnectionState = (): "online" | "degraded" | "offline" => {
    if (props.hub === null || !hubReady() || hubFailed()) return "offline";
    if (
      props.engineAlert != null ||
      activeStageRefusalNotice() !== null ||
      props.hub?.episodes === null
    ) {
      return "degraded";
    }
    return "online";
  };

  const renderAssistantPanel = () => (
    <HubAssistantPanel
      connectionState={assistantConnectionState()}
      assistantName={assistantName()}
      engineLabel={props.engineName}
      gateEvents={gateEvents()}
      l1Messages={l1Messages()}
      l2Cards={l2Cards()}
      userMessages={userMessages()}
      draft={hubDraft()}
      sending={isComposerBusy()}
      composerStatus={composerStatus() ?? undefined}
      highlightedL2Id={highlightedL2Id()}
      highlightSeq={highlightSeq()}
      quickChips={QUICK_CHIPS}
      detailMode={detailMode()}
      focusComposerSeq={focusComposerSeq()}
      timeline={assistantTimeline()}
      aliasCandidates={aliasCandidatesFromScene(scopedSceneIr())}
      routeNotice={routeNotice() ?? undefined}
      onRename={renameAssistant}
      onOpenSettings={() => {
        activeView.set("settings");
        if (isNarrow()) hubOpen.set(false);
      }}
      onOpenContextModal={() => contextModalOpen.set(true)}
      onSelectL2Option={selectL2Option}
      onConfirmL2={(cardId) => void confirmL2(cardId)}
      onRetryL2={(cardId) => void confirmL2(cardId)}
      dispatchReceipt={dispatchReceipt() ?? undefined}
      onJumpNode={(nodeId) => openInspector(nodeId, "brief")}
      onJumpSurface={handleJumpSurface}
      onChangeDraft={(text) => hubDraft.set(text)}
      onSend={() => void sendHubMessage()}
      onCancel={activeCancelHandler()}
      onQuickChip={handleQuickChip}
      onAdoptAndSend={(alias) => void adoptAndSendAlias(alias)}
      onFollowUpAlias={handleMentionActor}
    />
  );

  const memoryMinds = () => Object.values(mindsByFactory());
  const scopedMemoryMinds = () => {
    const scope = scopeFactoryId();
    const minds = memoryMinds();
    return scope === null ? minds : minds.filter((mind) => mind.factoryId === scope);
  };
  const mindScopeLabel = (mind: MindcoreNodeSnapshot): string => {
    if (mind.factoryId === "hub") return detailMode() ? mind.label : "全局规则";
    const factoryName =
      factories().find((item) => item.id === mind.factoryId)?.name ??
      clusters().find((item) => item.id === mind.factoryId)?.name;
    if (factoryName !== undefined) return factoryName;
    return detailMode() ? mind.label : "项目记忆";
  };

  const memoryScopes = (): readonly MemoryPanelScope[] => {
    const scopes: MemoryPanelScope[] = [];
    const seen = new Set<string>();
    for (const mind of memoryMinds()) {
      if (seen.has(mind.factoryId)) continue;
      seen.add(mind.factoryId);
      scopes.push({
        id: mind.factoryId,
        label: mindScopeLabel(mind),
        isGlobal: mind.factoryId === "hub",
      });
    }
    for (const factory of factories()) {
      if (seen.has(factory.id)) continue;
      seen.add(factory.id);
      scopes.push({ id: factory.id, label: factory.name, isGlobal: false });
    }
    return scopes;
  };

  const memoryItems = (): readonly MemoryPanelItem[] => {
    const items: MemoryPanelItem[] = [];
    for (const mind of memoryMinds()) {
      const scopeLabel = mindScopeLabel(mind);
      const isGlobal = mind.factoryId === "hub";
      for (const cand of mind.candidates) {
        if (cand.status !== "pending") continue;
        items.push({
          id: cand.id,
          scopeId: mind.factoryId,
          scopeLabel,
          text: cand.text,
          ...(detailMode() ? { meta: cand.source } : {}),
          status: "pending",
          isGlobal,
        });
      }
      const notes: string[] = [];
      for (const note of mind.cognitionNotes) {
        if (!notes.some((entry) => entry.trim() === note.trim())) notes.push(note);
      }
      for (const cand of mind.candidates) {
        if (cand.status === "promoted" && !notes.some((entry) => entry.trim() === cand.text.trim())) {
          notes.push(cand.text);
        }
      }
      notes.forEach((note, index) => {
        items.push({
          id: `kept-${mind.factoryId}-${index}`,
          scopeId: mind.factoryId,
          scopeLabel,
          text: note,
          status: "kept",
          isGlobal,
        });
      });
    }
    return items;
  };

  const buildMemoryPanelProps = (inDrawer: boolean): MemoryPanelProps => {
    const scopes = memoryScopes();
    const rawScope = memoryScope();
    const scopeId = inDrawer && rawScope === "all" ? (scopes[0]?.id ?? "all") : rawScope;
    const memories = sceneIr().memories;
    const sceneMemory =
      scopeId === "all"
        ? (memories.find((memory) => memory.scope === "hub") ?? memories[0])
        : scopeId === "hub"
          ? memories.find((memory) => memory.scope === "hub")
          : memories.find((memory) => memory.scope === "factory" && memory.factoryId === scopeId);
    return {
      scopeId,
      scopes,
      items: memoryItems(),
      inDrawer,
      assistantName: assistantName(),
      actionNotice: inspectorActionNotice(),
      detailMode: detailMode(),
      ...(sceneMemory !== undefined ? { mindcoreLiveConnected: sceneMemory.liveConnected } : {}),
      ...(sceneMemory?.mcpBinaryAvailable !== undefined
        ? { mcpBinaryAvailable: sceneMemory.mcpBinaryAvailable }
        : {}),
      ...(sceneMemory?.mcpCommandHint !== undefined
        ? { mcpCommandHint: sceneMemory.mcpCommandHint }
        : {}),
      onScopeChange: (nextScope) => memoryScope.set(nextScope),
      onKeep: (item) => void handleReviewCandidate(item.scopeId, item.id, "promote"),
      onIgnore: (item) => void handleReviewCandidate(item.scopeId, item.id, "drop"),
      onKeepAll: (targetScope) => {
        const targets = memoryMinds().filter(
          (mind) =>
            (targetScope === "all" || mind.factoryId === targetScope) &&
            mind.candidates.some((cand) => cand.status === "pending"),
        );
        void (async () => {
          for (const mind of targets) {
            await handleAbsorbAll(mind.factoryId);
          }
        })();
      },
      onSync: (item, targetScopeId) => void handleSyncMemoryItem(item, targetScopeId),
    };
  };

  const renderMemoryModuleView = () => (
    <Scroll testID="memory-module-view" class="min-h-0 flex-1 bg-surface">
      <View class="p-4 pb-10">
        <MemoryPanel {...buildMemoryPanelProps(false)} />
      </View>
    </Scroll>
  );

  const renderStageRefusalBanner = () => {
    const notice = activeStageRefusalNotice();
    if (notice === null) return null;
    const last = lastDispatchAttempt();
    const canRetry = notice.retryable && last !== null;
    const retryError = stageRefusalRetryError();
    return (
      <View class="pointer-events-none absolute left-0 right-0 top-3 z-40 flex-row items-start justify-center px-3.5">
        <View
          testID="stage-refusal-banner"
          role="alert"
          class="pointer-events-auto max-w-[640px] flex-row flex-wrap items-center justify-between gap-2.5 rounded-(--radius-md) border border-warn bg-surface-raised px-3 py-2"
        >
          <View class="flex-row items-center gap-2">
            <View testID="stage-refusal-dot" class="h-2 w-2 shrink-0 rounded-(--radius-full) bg-warn" />
            <View class="min-w-0 flex-col gap-0.5">
              <Text testID="stage-refusal-summary" class="text-(length:--text-copy) text-ink">
                {refusalLayer1Copy(notice.code)}
              </Text>
              {detailMode() ? (
                <Text testID="stage-refusal-detail" class="text-(length:--text-label) text-ink-dim">
                  {`${notice.code} · ${notice.retryable ? "可安全重试" : "暂不可直接重试"}`}
                </Text>
              ) : null}
            </View>
          </View>
          <View class="shrink-0 flex-row flex-wrap items-center gap-1.5">
            {!notice.retryable ? (
              <Text testID="stage-refusal-guidance" class="text-(length:--text-label) text-ink-dim">
                请调整后重新发送。
              </Text>
            ) : !canRetry ? (
              <Text testID="stage-refusal-guidance" class="text-(length:--text-label) text-ink-dim">
                请重新发送上一条消息。
              </Text>
            ) : null}
            {retryError !== null && retryError.notice === notice ? (
              <Text testID="stage-refusal-retry-error" class="text-(length:--text-label) text-warn">
                {retryError.message}
              </Text>
            ) : null}
            {canRetry ? (
              <Button
                testID="stage-refusal-retry"
                disabled={stageRefusalRetrying()}
                onPress={() => void retryStageRefusal()}
                class={`min-h-7 items-center justify-center rounded-(--radius-sm) border border-warn bg-surface-raised px-2.5 py-0.5 disabled:opacity-40 ${FOCUS_RING}`}
              >
                <Text class="text-(length:--text-label) font-semibold text-warn">
                  {stageRefusalRetrying() ? "重试中……" : "重试"}
                </Text>
              </Button>
            ) : null}
            <Button
              testID="stage-refusal-dismiss"
              onPress={() => {
                dismissedStageRefusal.set(notice);
                stageRefusalRetryError.set(null);
              }}
              class={`min-h-7 items-center justify-center rounded-(--radius-sm) border border-edge px-2 py-0.5 ${FOCUS_RING}`}
            >
              <Text class="text-(length:--text-label) text-ink-faint">收起</Text>
            </Button>
          </View>
        </View>
      </View>
    );
  };

  const renderInspectorDock = () => {
    if (drawerMode() === null) return null;
    return (
      <View
        class={
          isNarrow()
            ? "h-full min-w-0 flex-1 flex-col bg-surface"
            : "h-full w-[372px] shrink-0 flex-col bg-surface"
        }
      >
        <NodeInspectorDrawer
          open={drawerMode() !== null}
          assistantName={assistantName()}
          mode={drawerMode() === "memory" ? "mind" : inspectorMode()}
          activeTab={drawerTab()}
          pair={selectedExchangePair()}
          exchanges={scopedSceneIr().recentExchanges}
          actors={scopedSceneIr().actors}
          contextActorId={selectedExchangePair() !== null ? (drawerContextActorId() ?? undefined) : undefined}
          hcLabelSyncEnabled={hcLabelSyncEnabled()}
          onChangeHcLabelSync={(enabled) => hcLabelSyncEnabled.set(enabled)}
          node={drawerMode() === "memory" ? null : inspectedNode()}
          mind={inspectedMind()}
          memoryPanelProps={drawerMode() === "memory" ? buildMemoryPanelProps(true) : undefined}
          l2Card={drawerMode() === "memory" ? null : inspectedL2Card()}
          actionNotice={drawerMode() === "memory" ? null : inspectorActionNotice()}
          escapeDisabled={contextModalOpen()}
          detailMode={detailMode()}
          takingOver={isNodeTakingOver(inspectedNode())}
          hub={props.hub}
          actor={inspectedActor()}
          factories={factories().map((f) => ({ id: f.id, name: f.name }))}
          sceneMemory={inspectedSceneMemory()}
          harnessSummary={inspectedHarnessSummary()}
          externalTerminalTail={inspectedExternalTerminalTail()}
          onRefreshExternalTerminalTail={() => {
            const node = inspectedNode();
            if (node !== null) loadExternalTerminalTail(node.addr, inspectedActor()?.factoryId ?? node.factoryId);
          }}
          onOpenPrLink={(prRef, previewUrl) => {
            const node = inspectedNode();
            const actor = inspectedActor();
            handleOpenPrDeepLink({
              factoryId: actor?.factoryId ?? node?.factoryId ?? "hub",
              nodeId: node?.id ?? prRef,
              label: prRef,
              prRef,
              ...(previewUrl !== undefined ? { previewUrl } : {}),
              ...(actor?.bundleId !== undefined ? { bundleId: actor.bundleId } : {}),
            });
          }}
          refusalNotice={props.refusalNotice}
          onRetryRefusal={retryLatestRefusal}
          refusalRetryAvailable={lastDispatchAttempt() !== null}
          adoptPreview={adoptPreviewState()}
          adoptSourceFactoryIds={factories()
            .map((factory) => factory.id)
            .filter((id) => id !== (inspectedMind()?.factoryId ?? ""))}
          onChangeMode={(mode) => inspectorMode.set(mode)}
          onChangeTab={(tab) => {
            drawerTab.set(tab);
            if (tab !== "collab") selectedExchangePair.set(null);
          }}
          onMentionActor={handleMentionActor}
          onAdoptExternalActor={handleAdoptExternalActor}
          onUpdateActorIdentity={handleUpdateActorIdentity}
          onOpenActorSubCanvas={openActorSubCanvas}
          onOpenSettings={() => {
            externalInspectedNode.set(null);
            drawerMode.set(null);
            selectedExchangePair.set(null);
            activeView.set("settings");
            if (isNarrow()) hubOpen.set(false);
          }}
          onClose={() => {
            externalInspectedNode.set(null);
            selectedExchangePair.set(null);
            drawerMode.set(null);
          }}
          onOpenMStarView={(node) => void handleOpenMStarView(node)}
          onTakeoverHerdr={(node) =>
            void handleTakeoverHerdr(node.addr, node.factoryId, node.id)
          }
          onHandBack={(node) => void performHandBack(node.id)}
          onAdoptPreview={(sourceId) => void handleAdoptPreview(sourceId)}
          onAdopt={(item) => void handleAdoptItem(item)}
          onSelectL2Option={selectL2Option}
          onConfirmL2={(cardId) => void confirmL2(cardId)}
          onReviewCandidate={(factoryId, candidateId, action) =>
            void handleReviewCandidate(factoryId, candidateId, action)
          }
          onAbsorbAll={(factoryId) => void handleAbsorbAll(factoryId)}
        />
      </View>
    );
  };

  const toggleCreateFactory = (): void => {
    newName.set("");
    createFailed.set(false);
    creating.set(!creating());
  };

  const renderSettingsView = () => (
    <HubSettingsView
      assistantName={assistantName()}
      engineName={props.engineName}
      catalogTier={props.catalogTier}
      modelSummary={props.modelSummary}
      onRenameAssistant={renameAssistant}
      onChangeEngine={props.onOpenEngineSwitcher ?? props.onChangeEngine}
      onOpenModel={openModelDrawer}
      onOpenMemory={props.hub !== null && hubReady() && !hubFailed() ? () => selectModuleView("memory") : undefined}
      mindcoreLiveConnected={anyMindLive()}
      detailMode={detailMode()}
      hcLabelSyncEnabled={hcLabelSyncEnabled()}
      onChangeHcLabelSync={(enabled) => void changeHcLabelSync(enabled)}
      login={props.login}
      updater={props.updater}
      onToggleLogin={props.onToggleLogin}
      petVisible={petVisible()}
      onTogglePet={props.onTogglePet}
      onMeasureContent={props.onMeasureContent}
      consoleShortcutState={props.consoleShortcutState?.() ?? "registered"}
      petShortcutState={props.petShortcutState?.() ?? "registered"}
      onRetryConsoleShortcut={props.onRetryConsoleShortcut}
      onRetryPetShortcut={props.onRetryPetShortcut}
    />
  );

  const renderPrimaryView = () => {
    const view = activeView();
    if (view === "team") {
      return (
        <WorkTemplatesView
          snapshot={templateSnapshot()}
          savedSnapshot={savedTemplateSnapshot()}
          onDiscardChanges={discardTemplateChanges}
          onChangeRoleCard={updateRoleCard}
          onChangeLeafRole={updateLeafRole}
          onSave={() => void saveTemplates()}
          saveNotice={templateSaveNotice()}
          detailMode={detailMode()}
          engineCatalog={AGENT_CATALOG}
        />
      );
    }
    if (view === "repos") {
      return (
        <View testID="repos-module-view" class="relative min-h-0 flex-1 flex-col">
          <RepoMountPanel
            hub={props.hub}
            open={true}
            assistantName={assistantName()}
            factories={factories()}
            selectedFactoryId={selected()?.factoryId ?? factories()[0]?.id ?? null}
            orchestratorCounts={projectOrchestratorCounts(sceneIr().actors)}
            engineDispatchNotice={props.engineDispatchNotice}
            onFactoryCreated={async () => {
              const hub = props.hub;
              if (hub !== null) await loadSnapshot(hub, isDisposed);
            }}
            onFallbackLaunchOrche={(factoryId) => {
              const projectName = factories().find((f) => f.id === factoryId)?.name ?? factoryId;
              fillAssistantDraft(`新开工头推进项目「${projectName}」任务`, "已填入派活草稿，确认后发送");
              activeView.set("canvas");
            }}
            detailMode={detailMode()}
          />
        </View>
      );
    }
    if (view === "memory") {
      return renderMemoryModuleView();
    }
    if (view === "list") {
      return (
        <View class="relative min-h-0 flex-1 flex-row">
          <View testID="list-module-view" class="min-h-0 min-w-0 flex-1 flex-col">
            <ListFallbackView
              clusters={clusters()}
              pendingL2Cards={pendingL2Cards()}
              narrow={isNarrow()}
              detailMode={detailMode()}
              onInspectNode={(nodeId, mode) => openInspector(nodeId, mode)}
              onTakeover={(address, factoryId, nodeId) =>
                void handleTakeoverHerdr(address, factoryId, nodeId)
              }
              onJumpL2={(cardId) => jumpToL2(cardId)}
              onCreateProject={() => {
                newName.set("");
                createFailed.set(false);
                creating.set(true);
              }}
              onReturnCanvas={() => selectModuleView("canvas")}
            />
          </View>
          {renderInspectorDock()}
        </View>
      );
    }
    if (view === "settings") {
      return renderSettingsView();
    }
    const ir = sceneIr();
    return (
      <View class="relative min-h-0 flex-1 flex-row">
        <View testID="scene-stage-pane" class="relative min-w-0 flex-1 flex-col bg-surface">
          <View class="min-h-0 flex-1">
            <SceneRendererSurface
              rendererId={props.sceneRendererId ?? "factory-soft-dashboard"}
              ir={canvasIr()}
              events={sceneEvents()}
              actions={sceneActions()}
              assistantName={assistantName()}
              detailMode={detailMode()}
            />
          </View>
          {ir.factories.length === 0 ? (
            <View
              testID="scene-empty"
              class="absolute inset-0 z-10 flex-col items-center justify-center gap-2 bg-canvas-bg px-6"
              style={{ pointerEvents: "none" }}
            >
              <DecorativeGlyph glyph="✦" class="text-(length:--text-title) text-accent" />
              <Text class="text-(length:--text-title) font-semibold text-ink">从第一个项目开始</Text>
              <Text class="text-(length:--text-ui) text-ink-dim">把目标和团队放在一起，随时看见进展。</Text>
              <Button
                testID="new-factory"
                accessibilityLabel="+ 新建项目"
                onPress={toggleCreateFactory}
                style={{ pointerEvents: "auto" }}
                class={`mt-2 min-h-9 items-center justify-center rounded-(--radius-sm) bg-accent px-3.5 py-1.5 ${FOCUS_RING}`}
              >
                <Text class="text-(length:--text-label) font-semibold text-primary-ink">
                  + 新建项目
                </Text>
              </Button>
            </View>
          ) : null}
          {renderStageRefusalBanner()}
          {dynamicSurfaces().length > 0 ? (
            <Scroll class="min-h-0 shrink-0 border-t border-edge" contentClass="px-3 pb-3">
              <DynamicSurfaceSlot
                context={dynamicSurfaceContext()}
                surfaces={dynamicSurfaces()}
                liveSource={liveSource()}
                narrow={isNarrow()}
                decisionSelections={openuiDecisionSelections()}
                onSelectDecisionOption={(key, optionId) => {
                  openuiDecisionSelections.set({
                    ...openuiDecisionSelections(),
                    [key]: optionId,
                  });
                }}
                onAction={handleOpenUIAction}
                onPinToggle={handlePinSurface}
                onDismiss={handleDismissSurface}
              />
            </Scroll>
          ) : null}
        </View>
        {renderInspectorDock()}
      </View>
    );
  };

  return (
    <View
      testID="foreman-console"
      onLayout={(event) => {
        const nextWidth = event.bounds.size.width;
        if (!Number.isFinite(nextWidth) || nextWidth <= 0) return;
        const prevWidth = untracked(() => containerWidth());
        const wasWide = prevWidth === 0 || prevWidth >= NARROW_BREAKPOINT;
        const nowNarrow = nextWidth < NARROW_BREAKPOINT;
        containerWidth.set(nextWidth);
        if (wasWide && nowNarrow) {
          hubOpen.set(false);
        }
      }}
      class="relative h-full w-full flex-col bg-surface font-sans text-(length:--text-copy) text-ink"
    >
      {props.engineAlert != null ? (
        <View
          testID="engine-alert"
          class="flex-row items-center gap-2 border-b border-edge bg-surface-raised px-3 py-2"
        >
          <Text class="min-w-0 flex-1 text-(length:--text-label) text-warn">
            {detailMode() ? props.engineAlert : engineAlertDisplayText(props.engineAlert)}
          </Text>
          <Button
            testID="engine-alert-settings"
            accessibilityLabel="打开设置处理当前工作方式"
            onPress={handleSettingsPress}
            class={`min-h-8 shrink-0 items-center justify-center rounded-(--radius-sm) border border-edge-strong px-3 py-1 ${FOCUS_RING}`}
          >
            <Text class="text-(length:--text-label) font-semibold text-ink">
              打开设置
            </Text>
          </Button>
        </View>
      ) : null}

      {props.engineDispatchNotice != null && props.engineDispatchNotice.trim() !== "" ? (
        <View
          testID="engine-dispatch-notice"
          class="flex-row items-center gap-2 border-b border-edge bg-surface-raised px-3 py-1.5"
        >
          <Text class="min-w-0 flex-1 text-(length:--text-label) text-warn">
            {props.engineDispatchNotice}
          </Text>
          {props.hub !== null && hubReady() ? (
            <Button
              testID="engine-dispatch-notice-team"
              accessibilityLabel="打开团队分工配置驱动引擎"
              onPress={() => selectModuleView("team")}
              class={`min-h-7 shrink-0 items-center justify-center rounded-(--radius-sm) border border-edge-strong px-2.5 py-0.5 ${FOCUS_RING}`}
            >
              <Text class="text-(length:--text-label) font-semibold text-ink">
                团队分工
              </Text>
            </Button>
          ) : null}
        </View>
      ) : null}

      {settingsNotice() !== null ? (
        <View class="border-b border-edge bg-bubble px-3 py-2">
          <Text testID="hub-unready-settings-notice" class="text-(length:--text-label) text-accent">
            {settingsNotice()}
          </Text>
        </View>
      ) : null}

      {props.hub === null || !hubReady() || hubFailed() ? (
        activeView() === "settings" ? (
          <View
            testID="hub-settings-unready-shell"
            class="min-h-0 flex-1 flex-col bg-chrome-bg"
          >
            <View class="h-[42px] shrink-0 flex-row items-center gap-2 border-b border-edge bg-chrome-bg px-3">
              <Button
                testID="hub-settings-back"
                accessibilityLabel="返回工作台"
                onPress={() => selectModuleView("canvas")}
                class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge-strong px-3 py-1 ${FOCUS_RING}`}
              >
                <Text class="text-(length:--text-label) font-semibold text-ink">
                  返回工作台
                </Text>
              </Button>
            </View>
            {renderSettingsView()}
          </View>
        ) : (
          <View
            testID="hub-connecting"
            class="flex-1 items-center justify-center gap-3 bg-surface px-6"
          >
            {hubFailed() ? (
              <>
                <Text
                  testID="factory-error"
                  class="text-(length:--text-copy) text-warn"
                >
                  无法连接工作台，请重试或前往设置检查当前工作方式。
                </Text>
                <Button
                  testID="hub-failed-retry"
                  onPress={() => props.onRetryHub?.()}
                  class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface px-3 py-1 ${FOCUS_RING}`}
                >
                  <Text class="text-(length:--text-label) font-semibold text-ink">
                    重试连接
                  </Text>
                </Button>
                <Button
                  testID="hub-failed-settings"
                  onPress={handleSettingsPress}
                  class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface px-3 py-1 ${FOCUS_RING}`}
                >
                  <Text class="text-(length:--text-label) font-semibold text-ink">
                    打开设置
                  </Text>
                </Button>
              </>
            ) : (
              <Text class="text-(length:--text-copy) text-ink-dim">
                正在连接团队……
              </Text>
            )}
          </View>
        )
      ) : (
        <View class="min-h-0 flex-1 flex-col bg-chrome-bg">
          <View testID="v3-topbar" class="relative shrink-0" style={{ zIndex: 50 }}>
            <View
              testID="workbench-topbar"
              class="h-[42px] flex-row items-center justify-between gap-2 border-b border-edge bg-chrome-bg px-3"
            >
              <View class="min-w-0 flex-1 flex-row items-center gap-2">
                <View class="relative shrink-0" style={{ zIndex: 40 }}>
                  <Button
                    testID="project-switcher"
                    accessibilityLabel={`切换项目，${projectScopeLabel()}`}
                    selected={projectMenuOpen()}
                    expanded={projectMenuOpen()}
                    accessibilityState={{ selected: projectMenuOpen(), expanded: projectMenuOpen() }}
                    onPress={() => projectMenuOpen.set(!projectMenuOpen())}
                    class={`h-7 min-w-[112px] max-w-[200px] flex-row items-center justify-between gap-1.5 rounded-(--radius-xs) border border-edge bg-surface-raised px-2 ${FOCUS_RING} hover:bg-surface-hover`}
                  >
                    <Text style={{ numberOfLines: 1 }} class="text-(length:--text-label) font-semibold text-ink">
                      {projectScopeLabel()}
                    </Text>
                    <DecorativeGlyph glyph="▾" class="text-(length:--text-label) text-ink-faint" />
                  </Button>
                  {projectMenuOpen() ? (
                    <View
                      testID="project-switcher-menu"
                      class="absolute left-0 top-[32px] z-50 w-[220px] flex-col gap-0.5 rounded-(--radius-sm) border border-edge-strong bg-surface-raised p-1"
                    >
                      <Button
                        testID="project-switch-all"
                        selected={projectScope() === "all"}
                        accessibilityState={{ selected: projectScope() === "all" }}
                        onPress={() => selectProjectScope(null)}
                        class={`min-h-7 w-full items-center justify-start rounded-(--radius-xs) px-2 py-1 ${FOCUS_RING} ${
                          projectScope() === "all" ? "bg-bubble" : "hover:bg-surface-hover"
                        }`}
                      >
                        <Text class="text-(length:--text-label) font-semibold text-ink">全部项目</Text>
                      </Button>
                      {factories().map((factory) => (
                        <Button
                          testID={`project-switch-${factory.id}`}
                          selected={projectScope() === factory.id}
                          accessibilityState={{ selected: projectScope() === factory.id }}
                          onPress={() => selectProjectScope(factory.id)}
                          class={`min-h-7 w-full items-center justify-start rounded-(--radius-xs) px-2 py-1 ${FOCUS_RING} ${
                            projectScope() === factory.id ? "bg-bubble" : "hover:bg-surface-hover"
                          }`}
                        >
                          <Text style={{ numberOfLines: 1 }} class="text-(length:--text-label) text-ink">
                            {factory.name}
                          </Text>
                        </Button>
                      ))}
                    </View>
                  ) : null}
                </View>
                <Text
                  testID="console-header-title"
                  role="header"
                  style={{ numberOfLines: 1, textOverflow: "ellipsis" }}
                  class="shrink-0 text-(length:--text-heading) font-semibold text-ink"
                >
                  {navTabLabel(activeView(), detailMode())}
                </Text>
                {factories().length > 0 ? (
                  <>
                    <Text class="text-(length:--text-label) text-ink-faint">/</Text>
                    <View
                      testID="workbench-status-summary"
                      class="flex-row items-center gap-1.5 rounded-(--radius-full) border border-edge bg-surface px-2 py-0.5"
                    >
                      <View class="h-1.5 w-1.5 rounded-(--radius-full) bg-accent" />
                      <Text class="text-(length:--text-label) text-ink-dim">
                        {`${scopedSceneIr().machines.length} 台设备 · ${scopedSceneIr().actors.filter((actor) => actor.state === "working").length} 项进行`}
                      </Text>
                    </View>
                  </>
                ) : null}
              </View>

              <View class="shrink-0 flex-row items-center gap-1.5">
                {renderAttentionControls()}
                <Button
                  testID="detail-mode-toggle"
                  accessibilityLabel="显示详情"
                  selected={detailMode()}
                  expanded={detailMode()}
                  accessibilityState={{
                    selected: detailMode(),
                    pressed: detailMode(),
                    expanded: detailMode(),
                  }}
                  onPress={() => detailMode.set(!detailMode())}
                  class={`h-7 items-center justify-center rounded-(--radius-sm) border px-2.5 ${FOCUS_RING} ${
                    detailMode() ? "border-accent bg-surface-hover" : "border-edge-strong bg-surface-raised"
                  }`}
                >
                  <Text class={`text-(length:--text-label) ${detailMode() ? "font-semibold text-accent" : "text-ink-dim"}`}>
                    显示详情
                  </Text>
                </Button>
                {factories().length > 0 ? (
                  <Button
                    testID="new-factory"
                    accessibilityLabel="+ 新建项目"
                    onPress={toggleCreateFactory}
                    class={`h-7 items-center justify-center rounded-(--radius-sm) border border-accent bg-accent px-2.5 ${FOCUS_RING}`}
                  >
                    <Text class="text-(length:--text-label) font-semibold text-primary-ink">
                      + 新建项目
                    </Text>
                  </Button>
                ) : null}
                <Button
                  testID="toggle-hub-btn"
                  accessibilityLabel={hubOpen() ? `收起 ${assistantName()}` : `展开 ${assistantName()}`}
                  selected={hubOpen()}
                  expanded={hubOpen()}
                  accessibilityState={{ pressed: hubOpen(), expanded: hubOpen() }}
                  onPress={() => hubOpen.set(!hubOpen())}
                  class={`h-7 items-center justify-center rounded-(--radius-sm) border px-2.5 ${FOCUS_RING} ${
                    hubOpen()
                      ? "border-accent bg-surface-hover"
                      : "border-edge-strong bg-surface-raised"
                  }`}
                >
                  <Text
                    class={`text-(length:--text-label) font-semibold ${
                      hubOpen() ? "text-accent" : "text-ink"
                    }`}
                  >
                    {assistantName()}
                  </Text>
                </Button>
              </View>
            </View>
          </View>

          {creating() ? (
            <View class="flex-row flex-wrap items-center gap-2 border-b border-edge bg-surface-raised px-3 py-2">
              <Input
                testID="new-factory-input"
                accessibilityLabel="新项目名称"
                maxLength={80}
                value={newName()}
                placeholder="输入项目名称"
                onChange={(event) => newName.set(event.value)}
                onSubmit={() => void createNewFactory()}
                class="min-h-8 min-w-[200px] flex-1 rounded-(--radius-sm) border border-edge-strong bg-surface px-2.5 py-1 text-(length:--text-copy) text-ink focus-visible:ring-2 focus-visible:ring-focus"
              />
              {createFailed() ? (
                <Text
                  testID="factory-error"
                  class="text-(length:--text-label) text-warn"
                >
                  暂时无法保存项目，请稍后重试。
                </Text>
              ) : null}
              <Button
                testID="new-factory-create"
                disabled={newName().trim() === ""}
                onPress={() => void createNewFactory()}
                class={`min-h-8 items-center justify-center rounded-(--radius-sm) bg-accent px-3 py-1 disabled:opacity-40 ${FOCUS_RING}`}
              >
                <Text class="text-(length:--text-label) font-semibold text-primary-ink">
                  创建并进入
                </Text>
              </Button>
              <Button
                testID="new-factory-cancel"
                onPress={() => {
                  creating.set(false);
                  newName.set("");
                  createFailed.set(false);
                }}
                class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge px-2.5 py-1 ${FOCUS_RING}`}
              >
                <Text class="text-(length:--text-label) text-ink-dim">取消</Text>
              </Button>
            </View>
          ) : null}

          {globalAlarms().map((alarm) => (
            <View
              testID="global-alarm"
              class="flex-row items-center justify-between gap-2 border-b border-edge bg-surface-raised px-3 py-2"
            >
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-(length:--text-copy) text-ink">
                  后台值守发现一处异常，等你确认。
                </Text>
                {detailMode() ? (
                  <Text testID={`global-alarm-reason-${alarm.alarmId}`} class="text-(length:--text-label) text-ink-dim">
                    {alarm.reason}
                  </Text>
                ) : null}
              </View>
              <Button
                testID="global-alarm-ack"
                onPress={() => void acknowledgeGlobalAlarm(alarm.alarmId)}
                class={`min-h-8 rounded-(--radius-sm) bg-accent px-3 py-1 ${FOCUS_RING}`}
              >
                <Text class="text-(length:--text-label) font-semibold text-primary-ink">
                  确认已阅
                </Text>
              </Button>
            </View>
          ))}

          <View testID="workbench-body" class="min-h-0 min-w-0 flex-1 flex-row">
            <WorkbenchRail
              active={activeView()}
              pendingDecisionCount={pendingL2Cards().length}
              pendingMemoryCount={scopedMemoryMinds().reduce(
                (sum, mind) => sum + mind.candidates.filter((cand) => cand.status === "pending").length,
                0,
              )}
              onSelect={selectModuleView}
              onPet={() => petPopoverOpen.set(!petPopoverOpen())}
              petOpen={petPopoverOpen()}
            />
            {isNarrow() && hubOpen() ? (
              <View testID="assistant-dock" class="min-h-0 min-w-0 flex-1 flex-col border-l border-edge bg-surface">
                {renderAssistantPanel()}
              </View>
            ) : (
              <>
                <View testID="module-stage" class="min-h-0 min-w-0 flex-1 flex-col bg-canvas-bg">
                  {renderPrimaryView()}
                </View>
                {hubOpen() ? (
                  <View
                    testID="assistant-dock"
                    class="h-full w-[352px] shrink-0 flex-col border-l border-edge bg-surface"
                  >
                    {renderAssistantPanel()}
                  </View>
                ) : null}
              </>
            )}
          </View>

          <View
            testID="workbench-statusbar"
            class="h-[27px] shrink-0 flex-row items-center justify-between gap-2 border-t border-edge bg-chrome-bg px-3"
          >
            <View class="min-w-0 flex-1 flex-row items-center gap-2.5">
              {scopedSceneIr().machines.map((machine) => (
                <View testID={`statusbar-machine-${machine.id}`} class="flex-row items-center gap-1">
                  <View
                    class={`h-1.5 w-1.5 rounded-(--radius-full) ${
                      machine.status === "connected"
                        ? "bg-positive"
                        : machine.status === "offline"
                          ? "bg-danger"
                          : "bg-warn"
                    }`}
                  />
                  <Text class="text-(length:--text-label) text-ink-faint">
                    {bossMachineLabel(machine.rawName, detailMode())}
                  </Text>
                </View>
              ))}
            </View>
            <View class="shrink-0 flex-row items-center gap-2">
              <Text testID="statusbar-quiet" class="text-(length:--text-label) text-ink-faint">
                {detailMode()
                  ? `值守中 · 静默 ${scopedSceneIr().summary.filteredNoiseCount} 条`
                  : "值守中"}
              </Text>
            </View>
          </View>
        </View>
      )}

      {petPopoverOpen() ? (
        <View
          testID="pet-popover"
          role="dialog"
          accessibilityLabel="桌宠状态"
          class="absolute bottom-[35px] left-[64px] z-50 w-[266px] flex-col gap-2 rounded-(--radius-md) border border-edge-strong bg-surface-raised p-3"
        >
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-(length:--text-copy) font-semibold text-ink">桌宠状态</Text>
            <Button
              testID="pet-popover-close"
              accessibilityLabel="关闭桌宠状态"
              onPress={() => petPopoverOpen.set(false)}
              class={`h-6 w-6 items-center justify-center rounded-(--radius-sm) ${FOCUS_RING}`}
            >
              <DecorativeGlyph glyph="×" class="text-(length:--text-copy) text-ink-dim" />
            </Button>
          </View>
          <View class="flex-row items-center gap-3 rounded-(--radius-sm) border border-edge bg-code-bg p-2">
            <Canvas
              accessibilityElementsHidden
              style={{ width: 48, height: 48 }}
              draw={(cx, size) =>
                DEFAULT_PET_SKIN_RENDERER.draw(cx, size, petCue().kind, DEFAULT_PET_THEMES[0])
              }
            />
            <View class="min-w-0 flex-1 gap-1">
              <Text testID="pet-popover-cue" class="text-(length:--text-copy) font-semibold text-ink">
                {PET_CUE_LABELS[petCue().kind]}
              </Text>
              <Text testID="pet-popover-assistant" class="text-(length:--text-label) text-ink-dim">
                {assistantName()}
              </Text>
              <Text testID="pet-popover-status" class="text-(length:--text-label) text-ink-faint">
                {`${pendingL2Cards().length} 项待定 · ${runningLaneCount()} 项进行`}
              </Text>
            </View>
          </View>
          <View class="flex-row items-center justify-between gap-2 rounded-(--radius-sm) border border-edge bg-surface px-2.5 py-1.5">
            <View class="min-w-0 flex-1 flex-col gap-0.5">
              <Text class="text-(length:--text-label) text-ink-faint">桌宠浮窗</Text>
              <Text testID="pet-popover-window-state" class="text-(length:--text-label) font-semibold text-ink">
                {petVisible() ? "显示中" : "已隐藏"}
              </Text>
            </View>
            <Button
              testID="pet-popover-toggle"
              accessibilityLabel={petVisible() ? "隐藏桌宠浮窗" : "显示桌宠浮窗"}
              onPress={() => props.onTogglePet?.()}
              class={`min-h-7 shrink-0 items-center justify-center rounded-(--radius-sm) border border-edge-strong bg-surface-raised px-2.5 py-1 ${FOCUS_RING} hover:bg-surface-hover`}
            >
              <Text class="text-(length:--text-label) font-semibold text-ink">
                {petVisible() ? "隐藏桌宠" : "显示桌宠"}
              </Text>
            </Button>
          </View>
          <View class="flex-row flex-wrap items-center gap-1.5">
            <Button
              testID="pet-popover-decisions"
              disabled={pendingL2Cards().length === 0}
              onPress={() => {
                petPopoverOpen.set(false);
                jumpToL2();
              }}
              class={`min-h-8 items-center justify-center rounded-(--radius-sm) border px-2.5 py-1 disabled:opacity-40 ${FOCUS_RING} ${
                pendingL2Cards().length > 0
                  ? "border-accent bg-accent"
                  : "border-edge bg-surface"
              }`}
            >
              <Text class={`text-(length:--text-label) font-semibold ${pendingL2Cards().length > 0 ? "text-primary-ink" : "text-ink-dim"}`}>
                去拍板
              </Text>
            </Button>
            <Button
              testID="pet-popover-chat"
              onPress={() => {
                petPopoverOpen.set(false);
                hubOpen.set(true);
                focusComposerSeq.set(focusComposerSeq() + 1);
              }}
              class={`min-h-8 items-center justify-center rounded-(--radius-sm) border border-edge bg-surface px-2.5 py-1 ${FOCUS_RING}`}
            >
              <Text class="text-(length:--text-label) text-ink">打开对话</Text>
            </Button>
          </View>
        </View>
      ) : null}

      <ContextHandoffModal
        open={contextModalOpen()}
        assistantName={assistantName()}
        segments={contextSegments()}
        detailMode={detailMode()}
        onClose={() => contextModalOpen.set(false)}
      />
      <ModelDrawer
        open={modelOpen()}
        engineName={props.engineName}
        tier={props.catalogTier}
        view={drawerView()}
        selected={props.modelSelection}
        onSelect={props.onSelectModel}
        onRetry={openModelDrawer}
        onClose={closeModelDrawer}
      />
      <EngineSwitcher
        open={props.engineSwitcherOpen?.() ?? false}
        currentEngineId={AGENT_CATALOG.find((item) => item.name === props.engineName)?.entry ?? null}
        onCancel={props.onCancelEngineSwitcher ?? (() => {})}
        onApply={props.onApplyEngine ?? (() => {})}
        client={props.engineSwitcherClient}
      />
    </View>
  );
}
