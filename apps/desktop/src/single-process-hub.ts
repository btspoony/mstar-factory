/**
 * The in-process Hub runtime owned by the desktop shell: one bus, one store over the
 * single-writer SQLite handle, and the Foreman episode service driven through the
 * injected external brain port. No standalone process, control files or loopback probe.
 */
import { mkdir } from "fs/promises";
import { AgentsHub } from "agents-hub";
import type { LeaseDb } from "../../../packages/node/src/workspace/lease.ts";
import type { Factory } from "../../../packages/node/src/domain/factory.ts";
import type { CellId, FactoryId } from "../../../packages/node/src/domain/ids.ts";
import { createBus, type Bus, type WorkerSnapshot } from "../../../packages/hub/src/bus.ts";
import type {
  ExternalBrainFrame,
  ExternalBrainModel,
  ExternalBrainModelCatalog,
  ExternalBrainModelPreference,
  ExternalBrainPort,
  ExternalBrainRefusalCode,
  ExternalBrainResult,
  ExternalBrainSession,
  ExternalBrainTarget,
} from "../../../packages/hub/src/external-brain-port.ts";
import {
  deleteCanvasSurface,
  ensureCanvasSurfaceSchema,
  listCanvasSurfaces,
  setCanvasSurfacePinned,
  upsertCanvasSurface,
  type CanvasSurfaceRecord,
  type CanvasSurfaceResult,
  type UpsertCanvasSurfaceInput,
} from "../../../packages/hub/src/canvas-surfaces.ts";
import {
  aggregateExchangePairs,
  allocateUniqueActorAlias,
  classifyExchangeKind,
  deriveActorAlias,
  ensureActorCollabSchema,
  findActorIdentityByAlias,
  findActorIdentityByBinding,
  findActorIdentityForActor,
  listActorExchangeRows,
  normalizeAlias,
  parseHcEnvelopes,
  recordActorExchange,
  setActorIdentityHcLabelSynced,
  summarizeExchange,
  upsertActorIdentityRow,
  type ActorIdentity,
} from "../../../packages/hub/src/actor-collab.ts";
import {
  acknowledgeForemanAlarm,
  ensureForemanAlarmSchema,
  listForemanAlarms,
  recordForemanAlarm,
  type ForemanAlarm,
} from "../../../packages/hub/src/foreman-alarms.ts";
import {
  deleteRepoMount,
  ensureRepoMountSchema,
  listRepoMounts,
  upsertRepoMount,
  type PersistedRepoMount,
} from "../../../packages/hub/src/repo-mounts.ts";
import {
  admitIntent,
  applyIntentReceipt,
  buildRepairPrompt,
  ensureIntentSchema as ensureIntentTables,
  formatDispatchId,
  formatWorkerReportBlock,
  INTENT_PROTOCOL_INSTRUCTION,
  intentIdFor,
  listIntents as listIntentRows,
  parseDispatchId,
  parseMstarIntent,
  planIntentRepair,
  reconcileIntentViews,
  recordIntent,
  runIntentOutbox,
  type ForemanIntent,
  type IntentAction,
  type IntentContext,
  type IntentOutboxResult,
  type IntentReceipt,
  type LegacyIntentLogRow,
  type ReclaimProofLike,
  type RecordedIntent,
  type UnifiedIntentView,
  type WorkerReportBlock,
} from "../../../packages/hub/src/foreman-intent.ts";
import {
  projectConversation,
  type ConversationEntry,
  type ConversationSnapshot,
} from "../../../packages/hub/src/foreman-conversation.ts";
import {
  createForemanEpisodeService,
  type ForemanEpisodeEvent,
  type ForemanEpisodeService,
} from "../../../packages/hub/src/foreman-episode.ts";
import { redact } from "../../../packages/hub/src/foreman-redact.ts";
import type { TurnAdmission } from "../../../packages/hub/src/foreman-resident.ts";
import {
  createHandoffCompactor,
  ensureHandoffHeaderSchema,
  loadHandoffHeader,
  type HandoffCompactor,
  type HandoffCompactorFn,
  type HandoffHeaderRecord,
} from "../../../packages/hub/src/handoff-header.ts";
import {
  appendChiefMessage,
  claimNextInboxEvent,
  completeInboxEvent,
  createAttentionGate,
  createSessionScheduler,
  deleteTrackedDispatch,
  ensureHubEventSchema,
  failInboxEvent,
  hasInboxDedupeKey,
  listChiefMessages,
  listInboxEvents,
  listTrackedDispatches,
  acknowledgeOutboxCard,
  listUnacknowledgedOutboxCards,
  markOutboxDelivered,
  readOutboxFromCursor,
  reclaimExpiredInboxClaims,
  releaseInboxEvent,
  upsertTrackedDispatch,
  type AttentionGate,
  type HubInboxEvent,
  type SessionScheduler,
  type TrackedDispatchRow,
} from "../../../packages/hub/src/hub-events.ts";
import {
  buildFactorySceneIR,
  toSceneEventIR,
  type FactorySceneIR,
  type SceneActorAdoptionMode,
  type SceneActorIR,
  type SceneActorRole,
  type SceneActorState,
  type SceneActorUsageIR,
  type SceneDecisionIR,
  type SceneEventIR,
  type SceneEventInput,
  type SceneExchangeRecordIR,
  type SceneFactoryIR,
  type SceneHarnessSummaryIR,
  type SceneMachineIR,
  type SceneMachineKind,
  type SceneMachineStatus,
  type SceneMemoryCandidateIR,
  type SceneMemoryIR,
  type SceneRefusalNoticeIR,
  type SceneRepoRefIR,
  type SceneToolCallIR,
} from "../../../packages/hub/src/scene-ir.ts";
import {
  resolveMindDirectory,
  utf8ByteLength,
  type MindcoreCandidate,
  type MindcoreCandidateStatus,
  type MindcoreClientPort,
  type MindcoreContextPack,
  type MindcoreErrorCode,
  type MindcoreHandlePort,
  type MindcoreOpenMode,
  type MindcoreResult,
} from "../../../packages/hub/src/mindcore-port.ts";
import { createStore, type Store } from "../../../packages/hub/src/store.ts";
import { createAgentsHubBrainPort, createDefaultHandoffCompactor } from "./agents-hub-brain";
import { appDataPaths, factoryPaths, type FactoryPaths } from "./app-data";
import { borrowMindcoreWrite, createMindcoreBridge } from "./mindcore-bridge";
import { OPENUI_SYSTEM_PREFIX } from "./openui/prompt";
import { createFactory as createFactoryDomain, listArchiveEntries } from "./nsh-node-domain";
import { openHubStore } from "./store-nsh";
import {
  createFactoryExec,
  isWorkerProfile,
  type AllHcTerminals,
  type AttachedRepo,
  type CreateWorktreeRequest,
  type DiffSummary,
  type FactoryExecCode,
  type FactoryExecPort,
  type FactoryExecResult,
  type GetWorkerRequest,
  type GetWorkerResult,
  type HcTerminal,
  type HcTerminalDetail,
  type HcTerminalLabelUpdate,
  type HcVersion,
  type HerdrFocusResult,
  type HerdrTemplatesResult,
  type KillWorkerRequest,
  type ListWorkersRequest,
  type OpenWorktreeRequest,
  type ReadWorkerRequest,
  type RehydrateReposValue,
  type RemovedWorktree,
  type RemoveWorktreeRequest,
  type RepoRehydrateEntry,
  type RmWorkerRequest,
  type RmWorkerResult,
  type RunSessionRequest,
  type RunSessionResult,
  type SendToWorkerRequest,
  type SendToWorkerResult,
  type WorkerKill,
  type WorkerList,
  type WorkerProfile,
  type WorktreeHead,
  type WorktreeInfo,
  type WorktreeStatus,
} from "./factory-exec";
import {
  createHcEventConsumer,
  isTerminalActivityEvent,
  resolveReadinessWaitMs,
  verifyInitialDispatch,
  type HcEventConsumer,
  type HcEventConsumerOptions,
} from "./hc-events";
import {
  isHcLabelSyncEnabled,
  readPreferences,
  writePreferences,
  type PreferencesIo,
  type StoredPreferences,
} from "./preferences";
import {
  createMstarViewBridge,
  isValidExactBundle,
  type MstarStatusSnapshot,
  type MstarViewBridge,
  type MstarViewBridgeOptions,
} from "./mstar-view-bridge";
import {
  createOutboxIngestor,
  type OutboxIngestor,
  type OutboxIngestorOptions,
} from "./outbox-ingest";
import {
  buildMultiOrcheLaunchSpecs,
  DEFAULT_WORK_TEMPLATE,
  readWorkTemplatesFile,
  renderTeamDivisionGuidance,
  type WorkTemplate,
} from "./work-templates";
import { DEFAULT_ASSISTANT_NAME, normalizeAssistantName } from "./console-state-copy";

interface MindcoreReasoningRequest {
  readonly kind: "pure_reasoning" | "structured_shot";
  readonly input: unknown;
}

interface MindcoreReasoningResult {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly code?: string;
}

export interface MindcoreReasoner {
  reason(request: MindcoreReasoningRequest): Promise<MindcoreReasoningResult>;
}

/** Optional worktree request carried beside the receiver-owned intent context. */
interface IntentWorktreeRequest {
  readonly repoHandle?: string;
  readonly baseRef?: string;
  readonly charterText?: string;
}

/** The local dispatch context; `worktreeRequest`/`workerProfile` choose the worktree and driver. */
interface IntentDispatchContext extends IntentContext {
  readonly repoHandle?: string;
  readonly baseRef?: string;
  readonly charterText?: string;
  readonly workerProfile: WorkerProfile;
  readonly workerName?: string;
  readonly parentAddress?: string;
  readonly templateName?: string;
  readonly worktreeRequest?: IntentWorktreeRequest;
}

type IntentDispatchOutcome =
  | {
      readonly ok: true;
      readonly intentId: string;
      readonly dispatched: true;
      readonly workerAddress: string;
    }
  | {
      readonly ok: true;
      readonly intentId: string;
      readonly dispatched: false;
      readonly action: IntentAction;
    }
  | { readonly ok: false; readonly code: string; readonly intentId?: string; readonly message?: string };

type WorkerHeadVerification =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: FactoryExecCode };

type OutboxIngestTemplate = Omit<
  OutboxIngestorOptions,
  "factoryExec" | "attentionGate" | "now" | "factoryId" | "outboxDir"
> & {
  readonly factoryId?: string;
  readonly outboxDir?: string;
};

interface SingleProcessHubOptions {
  readonly openDb?: () => Promise<LeaseDb | null>;
  readonly brain?: ExternalBrainPort | null;
  readonly closeBrain?: () => Promise<void>;
  readonly target: ExternalBrainTarget;
  readonly reasoner?: MindcoreReasoner | null;
  readonly now?: () => number;
  readonly sessionRequest?: (factoryId: FactoryId) => {
    readonly cwd?: string;
    readonly model?: ExternalBrainModelPreference;
  };
  readonly pathsFor?: (factoryId: FactoryId) => FactoryPaths | null;
  readonly mkdir?: (path: string, options: { readonly recursive: boolean }) => Promise<void>;
  readonly factoryExec?: FactoryExecPort | null;
  /** Supplies the engine-derived dispatch context for a settled Foreman turn; the Hub owns the ids. */
  readonly intentContext?: (factoryId: FactoryId, ids: IntentContext) => IntentDispatchContext | null;
  /** Local cell id for turn-driven intents; defaults to "main". */
  readonly intentCellId?: string;
  /** Working directory for the hub-level chief session; defaults to `appDataPaths(process.dataDir)?.hubState`. */
  readonly chiefCwd?: string;
  /** Initial model preference for the hub-level chief session. */
  readonly chiefModel?: ExternalBrainModelPreference | null;
  /** Dynamic model preference resolver for the hub-level chief session. */
  readonly resolveChiefModel?: () => ExternalBrainModelPreference | null | undefined;
  /** Debounce window for external terminal scene refresh events; defaults to 250 ms. */
  readonly externalSceneRefreshDebounceMs?: number;
  /** Resolves a chief dispatch intent to a target factory; falls back to matching `cell_id` by id or name. */
  readonly resolveChiefDispatchTarget?: (intent: ForemanIntent) => FactoryId | null;
  readonly hubMind?: MindcoreHandlePort | null;
  readonly factoryMindFor?: (factoryId: FactoryId) => MindcoreHandlePort | null;
  readonly handoffCompact?: HandoffCompactorFn;
  readonly attentionGate?: AttentionGate;
  readonly hcEvents?: Omit<HcEventConsumerOptions, "factoryExec" | "attentionGate" | "now"> | null;
  readonly outboxIngest?: OutboxIngestTemplate | null;
  readonly mstarView?: Omit<MstarViewBridgeOptions, "factoryExec" | "now"> | null;
  /** Event-core loop interval for the `hub_inbox` consumer; defaults to 250 ms. */
  readonly inboxPollMs?: number;
  /** Event-core loop interval for the `hub_outbox` cursor delivery; defaults to 250 ms. */
  readonly outboxPollMs?: number;
  /** Defaults to true; false disables auto-start and the inbox/outbox pump loops. */
  readonly eventCore?: boolean;
  readonly workTemplatesPath?: string;
  readonly readWorkTemplates?: () => Promise<readonly WorkTemplate[] | null>;
  readonly dataDir?: string;
  /** Injectable Mindcore bridge openers; defaults to the real `mindcore-nshm` bridge. */
  readonly mindcore?: {
    readonly openHub?: (dataDir: string) => Promise<MindcoreResult<MindcoreClientPort>>;
    readonly openFactory?: (
      dataDir: string,
      factoryId: FactoryId,
    ) => Promise<MindcoreResult<MindcoreClientPort>>;
    /** Optional short-lived write openers; defaults to a `read_write` bridge closed after one write. */
    readonly writeHub?: (dataDir: string) => Promise<MindcoreResult<MindcoreClientPort>>;
    readonly writeFactory?: (
      dataDir: string,
      factoryId: FactoryId,
    ) => Promise<MindcoreResult<MindcoreClientPort>>;
  };
  readonly mindcoreBindingFor?: (
    factoryId: FactoryId,
    dispatchId: string,
  ) => {
    readonly authorityRoot: string;
    readonly journalDir: string;
    readonly tenant: string;
    readonly mindId: string;
    readonly principalId: string;
  } | null;
  /** Injectable preferences filesystem seam for the default-on hc label sync toggle. */
  readonly preferencesIo?: PreferencesIo;
  /** Defaults to true; false disables the track-2 unfiltered external capture consumer. */
  readonly externalExchangeCapture?: boolean;
  /** Resolved `mstar-factory-mind` companion binary path; absent means `mcpBinaryAvailable: false`. */
  readonly mcpBinaryPath?: string;
  /** Readiness wait seam for initial interactive delivery; defaults to a real timer. */
  readonly readinessWait?: (ms: number) => Promise<void>;
  /** Resolves the current assistant persona name; defaults to `"小星"`. */
  readonly assistantName?: () => string;
}

export type ActorIdentityView = ActorIdentity;

export interface UpsertActorIdentityRequest {
  readonly actorId?: string;
  readonly address?: string;
  readonly alias?: string;
  readonly displayName?: string;
  readonly duty?: string;
  readonly adoptionMode?: SceneActorAdoptionMode;
  readonly machineId?: string;
  readonly repoKey?: string;
  readonly cwd?: string;
  readonly role?: SceneActorRole;
  readonly factoryId?: string;
}

export interface AdoptExternalActorRequest {
  readonly address: string;
  readonly alias?: string;
  readonly duty?: string;
  readonly factoryId?: string;
}

export interface ListActorExchangesFilter {
  readonly actorId?: string;
  readonly alias?: string;
  readonly limit?: number;
}

export interface SendToAliasRequest {
  readonly alias: string;
  readonly text: string;
  readonly onlyIfStatus?: "idle" | "working";
}

export type AliasRouteCode =
  | FactoryExecCode
  | "UNADOPTED_EXTERNAL"
  | "TAKING_OVER"
  | "UNKNOWN_ALIAS"
  | "AMBIGUOUS_ALIAS";

export type AliasRouteResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: AliasRouteCode };

export interface SendToAliasResult {
  readonly sent: boolean;
  readonly exchangeId: string;
  readonly actorId: string;
  readonly alias: string;
}

export interface SingleProcessHub {
  readonly bus: Bus;
  readonly store: Store;
  readonly episodes: ForemanEpisodeService | null;
  readonly reasoner: MindcoreReasoner | null;
  readonly factoryExec?: FactoryExecPort;
  readonly attentionGate?: AttentionGate;
  readonly scheduler?: SessionScheduler;
  readonly hcEvents?: HcEventConsumer | null;
  readonly externalHcEvents?: HcEventConsumer | null;
  readonly outboxIngestor?: OutboxIngestor | null;
  readonly mstarViewBridge?: MstarViewBridge | null;
  activeWork(): number;
  /** Resolves when the mount attempt settles, whether it succeeded or failed. */
  whenReady(): Promise<void>;
  /** True while any factory's resident has a human turn in flight. */
  turnActive(): boolean;
  drain(): Promise<void>;
  resume(): Promise<void>;
  dispose(): Promise<void>;
  listFactories(): Factory[];
  createFactory(name: string): Promise<Factory | null>;
  prepareFactory(factoryId: FactoryId): Promise<void>;
  readConversation(factoryId: FactoryId): Promise<ConversationSnapshot | null>;
  sendMessage(factoryId: FactoryId, text: string): Promise<TurnAdmission>;
  sendChiefMessage?(text: string): Promise<TurnAdmission>;
  listChiefMessages?(): readonly ConversationEntry[];
  readChiefConversation?(): Promise<ConversationSnapshot | null>;
  cancelChiefTurn?(): Promise<void>;
  setChiefSelectedFactory?(factoryId: FactoryId | null): void;
  setChiefModel?(model: ExternalBrainModelPreference | null): Promise<boolean>;
  pendingDecisionCounts?(): { readonly outboxL2: number; readonly mstarView: number };
  reviewChiefCandidate?(
    candidateId: string,
    action: "promote" | "drop",
  ): Promise<MindcoreResult<{ readonly candidateId: string; readonly status: "promoted" | "dropped" }>>;
  absorbChiefCandidates?(): Promise<ChiefAbsorbResult>;
  cancelTurn(factoryId: FactoryId): Promise<void>;
  listAlarms(): readonly ForemanAlarm[];
  acknowledgeAlarm(alarmId: string): boolean;
  listModels(): Promise<ExternalBrainResult<ExternalBrainModelCatalog>>;
  advertisedModels(factoryId: FactoryId): Promise<ExternalBrainResult<readonly ExternalBrainModel[]>>;
  currentModel(factoryId: FactoryId): Promise<ExternalBrainResult<ExternalBrainModel | null>>;
  // Optional on the interface so existing test fixtures keep compiling; live hubs
  // returned by `createSingleProcessHub` carry every member.
  ensureIntentSchema?(): void;
  attachRepo?(path: string, factoryId?: FactoryId): Promise<FactoryExecResult<AttachedRepo>>;
  rehydrateRepos?(entries: readonly RepoRehydrateEntry[]): Promise<FactoryExecResult<RehydrateReposValue>>;
  verifyRepo?(handle: string): Promise<FactoryExecResult<AttachedRepo>>;
  detachRepo?(handle: string): Promise<FactoryExecResult<{ readonly detached: boolean }>>;
  listMountedRepos?(factoryId?: FactoryId): readonly AttachedRepo[];
  repoBindingFor?(repoHandle: string): FactoryId | null;
  createWorktree?(request: CreateWorktreeRequest): Promise<FactoryExecResult<WorktreeInfo>>;
  openWorktree?(request: OpenWorktreeRequest): Promise<FactoryExecResult<WorktreeInfo>>;
  worktreeStatus?(handle: string): Promise<FactoryExecResult<WorktreeStatus>>;
  diffSummary?(handle: string, baseRef?: string): Promise<FactoryExecResult<DiffSummary>>;
  worktreeHead?(handle: string): Promise<FactoryExecResult<WorktreeHead>>;
  removeWorktree?(request: RemoveWorktreeRequest): Promise<FactoryExecResult<RemovedWorktree>>;
  probeHcVersion?(): Promise<FactoryExecResult<HcVersion>>;
  listWorkers?(request: ListWorkersRequest): Promise<FactoryExecResult<WorkerList>>;
  readWorker?(request: ReadWorkerRequest): Promise<FactoryExecResult<WorktreeStatus>>;
  formatWorkerReport?(output: string, reclaimProof?: ReclaimProofLike | null): WorkerReportBlock;
  readWorkerReport?(
    request: ReadWorkerRequest,
    reclaimProof?: ReclaimProofLike | null,
  ): Promise<FactoryExecResult<WorkerReportBlock>>;
  sendToWorker?(request: SendToWorkerRequest): Promise<FactoryExecResult<SendToWorkerResult>>;
  killWorker?(request: KillWorkerRequest): Promise<FactoryExecResult<WorkerKill>>;
  runSession?(request: RunSessionRequest): Promise<FactoryExecResult<RunSessionResult>>;
  getWorker?(request: GetWorkerRequest): Promise<FactoryExecResult<GetWorkerResult>>;
  rmWorker?(request: RmWorkerRequest): Promise<FactoryExecResult<RmWorkerResult>>;
  dispatchIntent?(
    factoryId: FactoryId,
    context: IntentDispatchContext,
    text: string,
  ): Promise<IntentDispatchOutcome>;
  listIntents?(factoryId?: FactoryId): readonly RecordedIntent[];
  reconcileLegacyIntents?(
    factoryId: FactoryId,
    legacyRows: readonly LegacyIntentLogRow[],
  ): readonly UnifiedIntentView[];
  verifyWorkerHead?(worktreeHandle: string, dispatchId: string): Promise<WorkerHeadVerification>;
  handoffHeader?(factoryId: FactoryId): HandoffHeaderRecord | null;
  listCanvasSurfaces?(options?: { readonly pinnedOnly?: boolean }): readonly CanvasSurfaceRecord[];
  pinCanvasSurface?(input: UpsertCanvasSurfaceInput): CanvasSurfaceResult<CanvasSurfaceRecord>;
  setCanvasSurfacePinned?(
    surfaceId: string,
    pinned: boolean,
  ): CanvasSurfaceResult<CanvasSurfaceRecord>;
  dismissCanvasSurface?(surfaceId: string): boolean;
  hubMind?(): MindcoreHandlePort | null;
  factoryMind?(factoryId: FactoryId): MindcoreHandlePort | null;
  getSceneSnapshot?(): Promise<FactorySceneIR>;
  subscribeSceneEvents?(listener: (event: SceneEventIR) => void): () => void;
  steerActor?(actorId: string, prompt: string): Promise<FactoryExecResult<{ readonly sent: boolean }>>;
  steerChief?(prompt: string): Promise<FactoryExecResult<{ readonly sent: boolean }>>;
  getLatestRefusal?(): SceneRefusalNoticeIR | null;
  clearLatestRefusal?(): void;
  setTakingOver?(
    actorId: string,
    takingOver: boolean,
  ): Promise<FactoryExecResult<{ readonly actorId: string; readonly takingOver: boolean }>>;
  listAllHcTerminals?(): Promise<FactoryExecResult<AllHcTerminals>>;
  getHcTerminalDetail?(address: string): Promise<FactoryExecResult<HcTerminalDetail>>;
  herdrFocus?(address: string): Promise<FactoryExecResult<HerdrFocusResult>>;
  listHerdrTemplates?(): Promise<FactoryExecResult<HerdrTemplatesResult>>;
  upsertActorIdentity?(input: UpsertActorIdentityRequest): Promise<FactoryExecResult<ActorIdentityView>>;
  adoptExternalActor?(input: AdoptExternalActorRequest): Promise<FactoryExecResult<ActorIdentityView>>;
  listActorExchanges?(filter?: ListActorExchangesFilter): Promise<readonly SceneExchangeRecordIR[]>;
  sendToAlias?(input: SendToAliasRequest): Promise<AliasRouteResult<SendToAliasResult>>;
  acknowledgeDecision?(input: {
    decisionId: string;
    optionId: string;
    source: "outbox" | "alarm" | "mstar_view";
    targetActorId?: string;
    note?: string;
  }): Promise<{
    ok: boolean;
    acknowledged: boolean;
    deliveredToOrche: boolean;
    deliveryCode?: string;
    message: string;
  }>;
  readActorTail?(input: {
    address: string;
    lines?: number;
  }): Promise<FactoryExecResult<{ address: string; text: string }>>;
  launchFactoryOrche?(input: {
    factoryId: FactoryId;
    repoHandle?: string;
    task: string;
    name?: string;
    parentAddress?: string;
  }): Promise<IntentDispatchOutcome>;
  refreshProjectHarnessState?(factoryId?: FactoryId): Promise<void>;
  getMstarViewBridge?(factoryId: string, repoHandle?: string): MstarViewBridge | null;
  resolveMstarDeeplink?(
    factoryId: string,
    bundleId?: string,
  ): { readonly deeplinkPath: string; readonly file?: string; readonly repoHandle?: string } | null;
  getHcLabelSyncEnabled?(): boolean;
  setHcLabelSyncEnabled?(enabled: boolean): Promise<boolean>;
}

/** A mounted hub carries every optional member as a required one. */
type LiveHub = Required<SingleProcessHub>;

interface BuiltHub {
  readonly hub: LiveHub;
  readonly ready: Promise<void>;
}

/** A started dispatch whose base HEAD is checked once when its worker leaves the live list. */
interface TrackedDispatch {
  readonly factoryId: string;
  readonly dispatchId: string;
  readonly worktreeHandle: string;
  readonly workerAddress?: string;
}

interface ActorTelemetryState {
  currentStep?: string;
  resumeToken?: string;
  usage?: SceneActorUsageIR;
  readonly recentToolCalls: SceneToolCallIR[];
}

const MAX_RECENT_TOOL_CALLS = 20;
const MAX_TELEMETRY_KEYS = 64;
const WAKE_CELL_ID_MAX_LENGTH = 80;

function fnv1a32Hex(input: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** Deterministic short hash keeps distinct long event ids on distinct cells. */
export function wakeCellIdFor(event: HubInboxEvent): CellId {
  const raw = event.eventId.length > 0 ? event.eventId : event.dedupeKey;
  const hash = fnv1a32Hex(raw);
  const sanitized = raw.replace(/[^A-Za-z0-9._-]/g, "-");
  const maxPrefix = WAKE_CELL_ID_MAX_LENGTH - "event-".length - 1 - hash.length;
  const prefix = (sanitized.length > 0 ? sanitized : "unknown").slice(0, maxPrefix);
  return `event-${prefix}-${hash}` as CellId;
}

const MANAGED_SCENE_ROLES: Readonly<Record<string, true>> = {
  orche: true,
  pm: true,
  mgr: true,
  drt: true,
  worker: true,
};

function sceneMachineKind(name: string): SceneMachineKind {
  if (name === "local") return "local";
  if (/vps|tailscale/i.test(name) || /(?:^|[-_./])ts(?:$|[-_./])/i.test(name)) return "tailscale";
  return "lan";
}

function sceneMachineStatus(state: string): SceneMachineStatus {
  if (state === "connected") return "connected";
  if (state === "offline" || state === "disconnected") return "offline";
  return "unknown";
}

function sceneActorRole(sessionRole: string | undefined): SceneActorRole {
  if (sessionRole === "orche") return "orche";
  if (sessionRole === "pm") return "pm";
  if (sessionRole === "mgr") return "mgr";
  return "drt";
}

function sceneActorState(terminal: HcTerminal, takingOver: boolean): SceneActorState {
  if (takingOver) return "taking_over";
  const status = terminal.status ?? "";
  if (/blocked|error/i.test(status)) return "blocked";
  const state = terminal.state ?? "";
  if (state === "finished" || state === "exited") return "done";
  if (state === "live") return status === "working" ? "working" : "idle";
  if (status === "working") return "working";
  return "idle";
}

function nonEmptyText(value: string | null | undefined): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

const SHELL_AGENT_NAMES: Readonly<Record<string, true>> = {
  zsh: true,
  bash: true,
  sh: true,
  fish: true,
  dash: true,
  ksh: true,
  ash: true,
  tcsh: true,
  csh: true,
  pwsh: true,
  powershell: true,
  cmd: true,
};

function isShellAgent(agent: string | null | undefined): boolean {
  const normalized = (agent ?? "").trim().toLowerCase();
  return normalized.length === 0 || SHELL_AGENT_NAMES[normalized] === true;
}

function sceneActorRoleOrExternal(sessionRole: string | undefined): SceneActorRole {
  if (sessionRole === "orche" || sessionRole === "pm" || sessionRole === "mgr" || sessionRole === "drt") {
    return sessionRole;
  }
  return "external";
}

function sceneActorFromTerminal(
  terminal: HcTerminal,
  detail: HcTerminalDetail | null,
  takingOver: boolean,
  identity: ActorIdentity | null = null,
): SceneActorIR {
  const labels = detail?.labels ?? {};
  const sessionRole = labels.session_role;
  const labelFactoryId = nonEmptyText(labels.factory_id);
  const factoryIdValue = nonEmptyText(identity?.factoryId) ?? labelFactoryId;
  const managed =
    labelFactoryId !== undefined ||
    (sessionRole !== undefined && MANAGED_SCENE_ROLES[sessionRole] === true);
  const address = terminal.address;
  const slash = address.indexOf("/");
  const machineId = slash > 0 ? address.slice(0, slash) : "local";
  const previewUrl = nonEmptyText(labels.preview_url);
  const bundleId = nonEmptyText(labels.bundle_id);
  const prRef = nonEmptyText(labels.pr_ref);
  const repoDisplayName = nonEmptyText(labels.repo_display_name);
  const branch = nonEmptyText(labels.branch);
  const engineProfile = nonEmptyText(labels.engine_profile);
  const modelName = nonEmptyText(labels.model_name);
  const createdMs = typeof detail?.created_ms === "number" ? detail.created_ms : null;
  const updatedMs =
    typeof detail?.status_ms === "number"
      ? detail.status_ms
      : typeof detail?.finished_ms === "number"
        ? detail.finished_ms
        : null;
  const parentId = nonEmptyText(terminal.parent);
  const agentKind = nonEmptyText(terminal.agent);
  const isShellNoise = isShellAgent(terminal.agent);
  const workspaceLabel = nonEmptyText(terminal.where);
  const alias = redact(
    identity?.alias ??
      deriveActorAlias({
        hcLabelAlias: labels["mstar.alias"],
        hcName: terminal.name ?? undefined,
        where: terminal.where ?? undefined,
        cwd: terminal.cwd ?? undefined,
        address,
      }),
  );
  const rawDuty = identity?.duty ?? nonEmptyText(labels["mstar.duty"]);
  const duty = rawDuty !== undefined ? redact(rawDuty) : undefined;
  const adoptionMode: SceneActorAdoptionMode =
    identity?.adoptionMode ?? (managed ? "managed" : "readonly_external");
  const hcLabelSynced = identity?.hcLabelSynced ?? false;
  return {
    id: address,
    address,
    machineId,
    ...(factoryIdValue !== undefined ? { factoryId: factoryIdValue } : {}),
    ...(parentId !== undefined ? { parentId } : {}),
    kind: managed ? (sessionRole === "orche" ? "managed_orche" : "managed_subagent") : "external_hc",
    role: managed ? sceneActorRole(sessionRole) : "external",
    title: terminal.name ?? address,
    statusSummary: terminal.status ?? terminal.state ?? "",
    state: sceneActorState(terminal, takingOver),
    takingOver,
    createdMs,
    updatedMs,
    ...(repoDisplayName !== undefined ? { repoDisplayName } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(engineProfile !== undefined ? { engineProfile } : {}),
    ...(modelName !== undefined ? { modelName } : {}),
    ...(previewUrl !== undefined ? { previewUrl } : {}),
    hasMStarView: previewUrl !== undefined || nonEmptyText(labels["mstar.view"]) !== undefined,
    ...(bundleId !== undefined ? { bundleId } : {}),
    ...(prRef !== undefined ? { prRef } : {}),
    ...(agentKind !== undefined ? { agentKind: redact(agentKind) } : {}),
    isShellNoise,
    ...(workspaceLabel !== undefined ? { workspaceLabel: redact(workspaceLabel) } : {}),
    alias,
    ...(duty !== undefined ? { duty } : {}),
    adoptionMode,
    hcLabelSynced,
  };
}

function inboxPayloadMatchesCard(
  payload: Record<string, unknown> | null,
  cardId: string,
  eventId: string,
  dedupeKey: string,
): boolean {
  if (eventId === cardId || dedupeKey === cardId) return true;
  if (payload === null) return false;
  for (const key of ["card_id", "cardId", "event_id", "eventId", "dedupe_key", "dedupeKey"]) {
    if (payload[key] === cardId) return true;
  }
  return false;
}

function targetAliasFromPayload(payload: Record<string, unknown> | null): string | undefined {
  if (payload === null) return undefined;
  const readAlias = (record: Record<string, unknown>): string | undefined => {
    const raw = record.targetAlias ?? record.target_alias;
    if (typeof raw !== "string") return undefined;
    const normalized = normalizeAlias(raw);
    return normalized.length > 0 ? normalized : undefined;
  };
  const direct = readAlias(payload);
  if (direct !== undefined) return direct;
  const nested = payload.payload;
  if (typeof nested !== "object" || nested === null || Array.isArray(nested)) return undefined;
  return readAlias(nested as Record<string, unknown>);
}

function extractReclaimProof(value: WorkerKill): ReclaimProofLike {
  const record = value as unknown as Record<string, unknown>;
  const nested = record.reclaimProof ?? record.reclaim_proof;
  if (typeof nested === "object" && nested !== null && !Array.isArray(nested)) {
    return nested as ReclaimProofLike;
  }
  if (typeof record.treeExit === "string" || typeof record.tree_exit === "string") {
    return {
      ...(typeof record.class === "string" ? { class: record.class } : {}),
      ...(record.treeExit !== undefined ? { treeExit: record.treeExit as string } : {}),
      ...(record.tree_exit !== undefined ? { tree_exit: record.tree_exit as string } : {}),
    };
  }
  // `factory-exec` WorkerKill only reports `{ killed, state }` without a tree-exit proof.
  return { class: "Unverified", treeExit: "unverified" };
}

/** Every live mount holds itself here for the updater's active-work gate and the console lookup. */
const heldRuntime = new Set<LiveHub>();

/** Module-local suffix so two messages sent in the same millisecond get distinct turn ids. */
let turnCounter = 0;

/** The hub-level chief assistant's dual-protocol prompt: mstar-intent + OpenUI + v0.4 persona semantics. */
export function hubChiefSystemPrompt(assistantName: string): string {
  return [
    INTENT_PROTOCOL_INSTRUCTION,
    "",
    OPENUI_SYSTEM_PREFIX,
    "",
    `你是${assistantName}（v0.4）——Hub 级常驻总助理，不隶属于任何项目，可直接回答进度、协调与决策问题。`,
    "Factory work is executed by interactive `hc --keep` `orche` sessions in separate terminals/worktrees that safely handle shell/git/tests/PR; never refuse a dispatch because it contains shell/test/commit wording.",
    "When emitting a dispatch intent, `cell_id` MUST be one of the factory ids or names listed under `### Factories` (never `main`); it selects the target factory, not a worktree cell.",
    "Mention the target factory name in the task when dispatching so the user-facing intent names the right factory.",
    'Reply naturally and concisely; never append mechanical repeated tags such as "已整理成大白话".',
    "L2 decision cards are zero-preselection. Never auto-open URLs.",
  ].join("\n");
}

export const HUB_CHIEF_SYSTEM_PROMPT = hubChiefSystemPrompt(DEFAULT_ASSISTANT_NAME);

const CHIEF_HISTORY_LIMIT = 20;
const CHIEF_RECALL_MAX_BYTES = 8_192;
const DISPATCH_MIND_SUMMARY_MAX_BYTES = 2_048;

interface DispatchMindBinding {
  readonly authorityRoot: string;
  readonly journalDir: string;
  readonly tenant: string;
  readonly mindId: string;
  readonly principalId: string;
}

/** Renders a budget-limited, redacted Factory Mind rule/decision summary. */
function formatDispatchMindSummary(pack: MindcoreContextPack): string {
  const lines: string[] = [];
  for (const record of pack.records) {
    const content = redact((record.summary ?? record.content).trim());
    if (content.length > 0) lines.push(`- ${content}`);
  }
  for (const entry of pack.knowledge) {
    const title = redact(entry.title?.trim() ?? "");
    const content = redact(entry.content.trim());
    const text = title.length > 0 ? `${title}: ${content}` : content;
    if (text.length > 0) lines.push(`- ${text}`);
  }
  let output = "";
  for (const line of lines) {
    const next = output.length === 0 ? line : `${output}\n${line}`;
    if (utf8ByteLength(next) > DISPATCH_MIND_SUMMARY_MAX_BYTES) break;
    output = next;
  }
  return output;
}

/** Renders the stdio MCP server parameters for `mstar-factory-mind` (no global config writes). */
function renderMcpGuidance(commandHint: string, binding: DispatchMindBinding): string {
  const command = commandHint.endsWith(" mcp") ? commandHint.slice(0, -4) : commandHint;
  const config = JSON.stringify({
    mcpServers: {
      "mstar-factory-mind": {
        command,
        args: ["mcp"],
        env: {
          MINDCORE_AUTHORITY_ROOT: binding.authorityRoot,
          MINDCORE_TENANT: binding.tenant,
          MINDCORE_MIND_ID: binding.mindId,
          MINDCORE_PRINCIPAL_ID: binding.principalId,
        },
      },
    },
  });
  return [
    "## mstar-factory-mind stdio MCP",
    `- command: ${commandHint}`,
    "- transport: stdio",
    "- env:",
    `  - MINDCORE_AUTHORITY_ROOT=${binding.authorityRoot}`,
    `  - MINDCORE_TENANT=${binding.tenant}`,
    `  - MINDCORE_MIND_ID=${binding.mindId}`,
    `  - MINDCORE_PRINCIPAL_ID=${binding.principalId}`,
    "- tool: factory_mind_ask（按需查询项目记忆/规矩并返回带引用回答）",
    "- config (JSON):",
    "```json",
    config,
    "```",
    "- 不修改外部 Harness 全局配置；仅在本会话按需使用上述参数。",
  ].join("\n");
}
const CHIEF_INTENT_ONLY_FALLBACK = "已收到，正在安排…";
const CHIEF_CANCELLED_COPY = "已停止本轮生成，可继续留言。";
const CHIEF_TURN_EVENT_FACTORY_ID = "hub";

export type ChiefAbsorbResult =
  | { readonly ok: true; readonly promoted: number; readonly promotedIds: readonly string[] }
  | {
      readonly ok: false;
      readonly code: MindcoreErrorCode;
      readonly message: string;
      readonly promoted: number;
      readonly promotedIds: readonly string[];
    };

/**
 * Resolves a chief dispatch intent: exact cell_id match, longest unique factory name/id match
 * inside the task/user text, selected factory, only factory; ties stay unresolved.
 */
function resolveDefaultChiefDispatchTarget(
  intent: ForemanIntent,
  factories: readonly Factory[],
  selectedFactoryId: FactoryId | null,
  userText: string,
): FactoryId | null {
  const requested = intent.cellId.trim();
  const lowered = requested.toLowerCase();
  const cellMatch = factories.find(
    (factory) => factory.id === requested || factory.name.trim().toLowerCase() === lowered,
  );
  if (cellMatch !== undefined) return cellMatch.id;
  const haystack = `${intent.task ?? ""}\n${userText}`.toLowerCase();
  const mentions: { readonly id: FactoryId; readonly length: number }[] = [];
  for (const factory of factories) {
    const tokens = [factory.name.trim().toLowerCase(), factory.id.trim().toLowerCase()];
    let best = 0;
    for (const token of tokens) {
      if (token.length < 2 || token.length <= best) continue;
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const boundary = new RegExp(`(^|[^A-Za-z0-9_])${escaped}([^A-Za-z0-9_]|$)`);
      if (boundary.test(haystack)) best = token.length;
    }
    if (best > 0) mentions.push({ id: factory.id, length: best });
  }
  if (mentions.length > 0) {
    mentions.sort((a, b) => b.length - a.length);
    const top = mentions[0]!;
    if (mentions.some((item) => item.length === top.length && item.id !== top.id)) return null;
    return top.id;
  }
  if (
    selectedFactoryId !== null &&
    factories.some((factory) => factory.id === selectedFactoryId)
  ) {
    return selectedFactoryId;
  }
  if (factories.length === 1) return factories[0]!.id;
  return null;
}

interface HubMindCandidateRow {
  readonly candidate_id: string;
  readonly mind_id: string;
  readonly summary: string;
  readonly kind: string;
  readonly principal: string;
  readonly status: string;
  readonly created_at: string;
}

function ensureHubMindCandidateSchema(db: LeaseDb): void {
  db.connection.exec(`
CREATE TABLE IF NOT EXISTS hub_mind_candidates (
  candidate_id TEXT PRIMARY KEY,
  mind_id      TEXT NOT NULL,
  summary      TEXT NOT NULL,
  kind         TEXT NOT NULL,
  principal    TEXT NOT NULL,
  status       TEXT NOT NULL,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS hub_mind_candidates_pending ON hub_mind_candidates(mind_id, status, created_at);
`);
}

function ensureTakeoverSchema(db: LeaseDb): void {
  db.connection.exec(`
CREATE TABLE IF NOT EXISTS hub_takeover_keys (
  takeover_key TEXT PRIMARY KEY,
  updated_at   INTEGER NOT NULL
);
`);
}

function loadTakeoverKeys(db: LeaseDb): string[] {
  const rows = db.connection
    .prepare("SELECT takeover_key FROM hub_takeover_keys")
    .all() as unknown as { readonly takeover_key: string }[];
  return rows
    .map((row) => row.takeover_key)
    .filter((key) => typeof key === "string" && key.length > 0);
}

function upsertTakeoverKeys(db: LeaseDb, keys: Iterable<string>, updatedAt: number): void {
  const stmt = db.connection.prepare(
    "INSERT OR REPLACE INTO hub_takeover_keys (takeover_key, updated_at) VALUES (?, ?)",
  );
  for (const key of keys) {
    if (key.length > 0) stmt.run(key, updatedAt);
  }
}

function deleteTakeoverKeys(db: LeaseDb, keys: Iterable<string>): void {
  const stmt = db.connection.prepare("DELETE FROM hub_takeover_keys WHERE takeover_key = ?");
  for (const key of keys) {
    if (key.length > 0) stmt.run(key);
  }
}

function insertHubMindCandidate(
  db: LeaseDb,
  input: {
    readonly candidateId: string;
    readonly mindId: string;
    readonly summary: string;
    readonly kind: string;
    readonly principal: string;
    readonly status: "pending" | "promoted" | "dropped";
    readonly createdAt: string;
  },
): void {
  db.connection
    .prepare(
      "INSERT OR REPLACE INTO hub_mind_candidates (candidate_id, mind_id, summary, kind, principal, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      input.candidateId,
      input.mindId,
      input.summary,
      input.kind,
      input.principal,
      input.status,
      input.createdAt,
    );
}

function listHubMindCandidates(
  db: LeaseDb,
  mindId: string,
  status?: "pending" | "promoted" | "dropped",
): HubMindCandidateRow[] {
  const columns = "candidate_id, mind_id, summary, kind, principal, status, created_at";
  if (status !== undefined) {
    return db.connection
      .prepare(
        `SELECT ${columns} FROM hub_mind_candidates WHERE mind_id = ? AND status = ? ORDER BY created_at ASC, candidate_id ASC`,
      )
      .all(mindId, status) as unknown as HubMindCandidateRow[];
  }
  return db.connection
    .prepare(
      `SELECT ${columns} FROM hub_mind_candidates WHERE mind_id = ? ORDER BY created_at ASC, candidate_id ASC`,
    )
    .all(mindId) as unknown as HubMindCandidateRow[];
}

function setHubMindCandidateStatus(
  db: LeaseDb,
  candidateId: string,
  status: "promoted" | "dropped",
): void {
  db.connection
    .prepare("UPDATE hub_mind_candidates SET status = ? WHERE candidate_id = ?")
    .run(status, candidateId);
}

function extractCapturedCandidateIds(value: unknown): readonly string[] {
  if (typeof value !== "object" || value === null || !("candidateIds" in value)) return [];
  const raw = value.candidateIds;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string" && item.length > 0);
}

const CANDIDATE_LIST_PAGE_LIMIT = 100;
const CANDIDATE_LIST_MAX_PAGES = 5;
/** Justified read bound for scene snapshots: 100 pages × 100 = 10,000 candidates. */
const SCENE_CANDIDATE_MAX_PAGES = 100;

interface NativeCandidateRead {
  readonly candidates: readonly MindcoreCandidate[];
  readonly truncated: boolean;
}

/**
 * Reads up to `maxPages` pages of native candidates; `truncated` is true when the page cap stopped
 * the read while `nextCursor` still advertised more. Null when the handle is a legacy test double.
 */
async function readNativeCandidates(
  mind: MindcoreHandlePort,
  status?: MindcoreCandidateStatus,
  maxPages = CANDIDATE_LIST_MAX_PAGES,
): Promise<MindcoreResult<NativeCandidateRead> | null> {
  if (typeof mind.listCandidates !== "function") return null;
  const listCandidates = mind.listCandidates.bind(mind);
  const candidates: MindcoreCandidate[] = [];
  let cursor: string | null | undefined;
  let truncated = false;
  for (let page = 0; page < maxPages; page += 1) {
    const result = await listCandidates({
      ...(status !== undefined ? { status } : {}),
      limit: CANDIDATE_LIST_PAGE_LIMIT,
      ...(cursor !== undefined && cursor !== null ? { cursor } : {}),
    });
    if (!result.ok) return result;
    candidates.push(...result.value.candidates);
    const next = result.value.nextCursor;
    if (typeof next !== "string" || next.length === 0) break;
    cursor = next;
    if (page === maxPages - 1) truncated = true;
  }
  return { ok: true, value: { candidates, truncated } };
}

function candidateProposedText(proposed: unknown): string {
  if (typeof proposed === "string") return proposed;
  if (typeof proposed !== "object" || proposed === null || Array.isArray(proposed)) return "";
  const content = (proposed as Record<string, unknown>).content;
  if (typeof content === "string") return content;
  if (typeof content === "object" && content !== null && !Array.isArray(content)) {
    const record = content as Record<string, unknown>;
    if (typeof record.text === "string") return record.text;
    if (typeof record.content === "string") return record.content;
    if (typeof record.summary === "string") return record.summary;
  }
  return "";
}

function mapNativeCandidate(
  candidate: MindcoreCandidate,
  scope: "hub" | "factory",
  factoryIdValue: string | undefined,
  principal: string,
): SceneMemoryCandidateIR {
  const proposed =
    typeof candidate.proposed === "object" &&
    candidate.proposed !== null &&
    !Array.isArray(candidate.proposed)
      ? (candidate.proposed as Record<string, unknown>)
      : null;
  const kind =
    typeof proposed?.kind === "string" && proposed.kind.length > 0 ? proposed.kind : "memory";
  const consumedOutcome =
    typeof candidate.consumedBy === "object" &&
    candidate.consumedBy !== null &&
    !Array.isArray(candidate.consumedBy)
      ? (candidate.consumedBy as Record<string, unknown>).outcome
      : candidate.consumedBy;
  const status: SceneMemoryCandidateIR["status"] =
    candidate.status === "pending"
      ? "pending"
      : consumedOutcome === "promoted"
        ? "promoted"
        : "dropped";
  const summary = candidateProposedText(candidate.proposed);
  return {
    id: candidate.candidateId,
    scope,
    ...(factoryIdValue !== undefined ? { factoryId: factoryIdValue } : {}),
    summary: (summary.length > 0 ? summary : candidate.candidateId).slice(0, 200),
    kind,
    principal,
    source: "mindcore",
    status,
  };
}

function formatChiefRecallContext(pack: MindcoreContextPack): string {
  const lines: string[] = [];
  for (const record of pack.records) {
    const content = redact((record.summary ?? record.content).trim());
    if (content.length > 0) lines.push(`- ${content}`);
  }
  for (const entry of pack.knowledge) {
    const title = redact(entry.title?.trim() ?? "");
    const content = redact(entry.content.trim());
    const text = title.length > 0 ? `${title}: ${content}` : content;
    if (text.length > 0) lines.push(`- ${text}`);
  }
  let output = "";
  for (const line of lines) {
    const next = output.length === 0 ? line : `${output}\n${line}`;
    if (utf8ByteLength(next) > CHIEF_RECALL_MAX_BYTES) break;
    output = next;
  }
  return output;
}

function openHubMindBridge(
  dataDir: string,
  mode: MindcoreOpenMode = "read_only",
): Promise<MindcoreResult<MindcoreClientPort>> {
  return createMindcoreBridge({
    dataDir,
    scope: { kind: "hub" },
    tenant: "mstar-factory",
    principalId: "hub-chief",
    mode,
  });
}

function openFactoryMindBridge(
  dataDir: string,
  factoryId: FactoryId,
  mode: MindcoreOpenMode = "read_only",
): Promise<MindcoreResult<MindcoreClientPort>> {
  return createMindcoreBridge({
    dataDir,
    scope: { kind: "factory", factoryId },
    tenant: "mstar-factory",
    principalId: `factory:${factoryId}`,
    mode,
  });
}

const EXPLICIT_MEMORY_TRIGGER_PATTERNS: readonly RegExp[] = [
  /记住|记下|记一下|请记|帮我记|牢记|铭记/,
  /以后都|以后一律|以后必须|以后不要|以后别|今后都|今后一律|今后必须|此后都|从此以后/,
  /规矩是|规矩：|定个规矩|立个规矩|按规矩/,
  /不要再|别再|不许再|禁止再|不能再/,
  /拍板(?:决定|通过|偏好|[：:])|我拍板|(?:就此|已经|已)拍板|定为|敲定|就这么定|决定用|决定以后/,
  /默认用|默认走|统一用|统一走|一律用|一律走|必须用|必须走/,
  /我偏好|我们偏好|偏好用|习惯用/,
  /\bremember\b|\bfrom now on\b|\balways (?:use|do|run|go with)\b|\bnever (?:use|do|run)\b|\bdon'?t ever\b|\brule is\b|\bdecision:\s|\bpreference:\s|\bkeep in mind\b/i,
];

/** Conservative deterministic gate for explicit rules/decisions/corrections/remember requests. */
function isExplicitMemoryText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  return EXPLICIT_MEMORY_TRIGGER_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/**
 * Ensures the Mind exists and has a saved profile, creating/saving only when missing.
 * Must run inside a short-lived `read_write` borrow so read-only opens never write.
 */
async function ensureMindForWrite(
  client: MindcoreClientPort,
  mindId: string,
  label: string,
): Promise<MindcoreResult<string>> {
  const listed = await client.listMinds();
  if (!listed.ok) return listed;
  const existing = listed.value.find((mind) => mind.mindId === mindId);
  let targetMindId = existing?.mindId;
  let created = false;
  if (targetMindId === undefined) {
    const createdMind = await client.createMind({ mindId, label });
    if (!createdMind.ok) return createdMind;
    targetMindId = createdMind.value.mindId;
    created = true;
  }
  if (!created) {
    const opened = await client.openMind(targetMindId);
    if (!opened.ok) return opened;
    try {
      if (typeof opened.value.profile !== "function") {
        return { ok: true, value: targetMindId };
      }
      const profile = await opened.value.profile();
      if (!profile.ok) return profile;
      if (profile.value !== null) return { ok: true, value: targetMindId };
    } finally {
      await opened.value.close();
    }
  }
  const saved = await client.saveProfile(targetMindId, { name: label, tags: [], aliases: [] });
  if (!saved.ok) return saved;
  return { ok: true, value: targetMindId };
}

interface MindProbe {
  readonly needsCreate: boolean;
  readonly needsProfile: boolean;
}

/** Read-only probe of whether a Mind or its saved profile still needs initialization. */
async function inspectMind(
  client: MindcoreClientPort,
  mindId: string,
): Promise<MindcoreResult<MindProbe>> {
  const listed = await client.listMinds();
  if (!listed.ok) return listed;
  const existing = listed.value.find((mind) => mind.mindId === mindId);
  if (existing === undefined) {
    return { ok: true, value: { needsCreate: true, needsProfile: true } };
  }
  const opened = await client.openMind(existing.mindId);
  if (!opened.ok) return opened;
  try {
    if (typeof opened.value.profile !== "function") {
      return { ok: true, value: { needsCreate: false, needsProfile: false } };
    }
    const profile = await opened.value.profile();
    if (!profile.ok) return profile;
    return { ok: true, value: { needsCreate: false, needsProfile: profile.value === null } };
  } finally {
    await opened.value.close();
  }
}

/** Ensures a Mind and its profile exist, writing only when the Mind or profile is missing. */
async function ensureMindHandle(
  client: MindcoreClientPort,
  mindId: string,
  label: string,
): Promise<MindcoreResult<MindcoreHandlePort>> {
  const listed = await client.listMinds();
  if (!listed.ok) return listed;
  const existing = listed.value.find((mind) => mind.mindId === mindId);
  let targetMindId = existing?.mindId;
  if (targetMindId === undefined) {
    const created = await client.createMind({ mindId, label });
    if (!created.ok) return created;
    targetMindId = created.value.mindId;
    const saved = await client.saveProfile(targetMindId, { name: label, tags: [], aliases: [] });
    if (!saved.ok) return saved;
    return client.openMind(targetMindId);
  }
  const opened = await client.openMind(targetMindId);
  if (!opened.ok) return opened;
  if (typeof opened.value.profile === "function") {
    const profile = await opened.value.profile();
    if (!profile.ok) {
      await opened.value.close();
      return profile;
    }
    if (profile.value !== null) return opened;
  }
  await opened.value.close();
  const saved = await client.saveProfile(targetMindId, { name: label, tags: [], aliases: [] });
  if (!saved.ok) return saved;
  return client.openMind(targetMindId);
}

interface ChiefLiveFacts {
  readonly alarms: readonly ForemanAlarm[];
  readonly decisions: readonly SceneDecisionIR[];
  readonly factories: readonly SceneFactoryIR[];
  readonly machines: readonly SceneMachineIR[];
  readonly recentExchanges: readonly SceneExchangeRecordIR[];
}

const CHIEF_FACTS_MAX_BYTES = 6_144;
const CHIEF_PROMPT_INPUT_MAX_BYTES = 12_288;
const CHIEF_FACT_LINE_MAX_CHARS = 240;
const CHIEF_BUDGET_MARKER = "- (truncated by budget)";

function clipUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let bytes = 0;
  let out = "";
  for (const char of text) {
    const size = utf8ByteLength(char);
    if (bytes + size > maxBytes) break;
    out += char;
    bytes += size;
  }
  return out;
}
const TERMINAL_WORKFLOW_STATUSES: Record<string, true> = {
  completed: true,
  complete: true,
  closed: true,
  archived: true,
  stopped: true,
  done: true,
  cancelled: true,
  canceled: true,
  failed: true,
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function clipFactText(value: string, maxChars = CHIEF_FACT_LINE_MAX_CHARS): string {
  const cleaned = redact(value).replace(/\s+/g, " ").trim();
  return cleaned.length > maxChars ? `${cleaned.slice(0, Math.max(0, maxChars - 3))}...` : cleaned;
}

function buildChiefPrompt(
  history: readonly ConversationEntry[],
  text: string,
  recallContext: string | null,
  factories: readonly Factory[],
  speaker: string,
  actors: readonly SceneActorIR[] = [],
  live: ChiefLiveFacts | null = null,
  assistantName: string = DEFAULT_ASSISTANT_NAME,
): string {
  const parts = [hubChiefSystemPrompt(assistantName)];
  // Memory, recent history and the current input share one byte budget with honest truncation.
  let inputBudget = CHIEF_PROMPT_INPUT_MAX_BYTES;
  let speakerLine = `${speaker}: ${text}`;
  if (utf8ByteLength(speakerLine) > inputBudget) {
    const marker = "...(truncated by budget)";
    speakerLine = `${clipUtf8Bytes(speakerLine, Math.max(0, inputBudget - utf8ByteLength(marker)))}${marker}`;
  }
  inputBudget -= utf8ByteLength(speakerLine);
  const redactedHistory = history.map((entry) => `${entry.role}: ${redact(entry.text)}`);
  const recentHistory: string[] = [];
  let historyTruncated = false;
  for (let index = redactedHistory.length - 1; index >= 0; index -= 1) {
    const line = redactedHistory[index]!;
    const cost = utf8ByteLength(line) + (recentHistory.length > 0 ? 1 : 0);
    if (cost > inputBudget) {
      historyTruncated = true;
      continue;
    }
    recentHistory.unshift(line);
    inputBudget -= cost;
  }
  if (historyTruncated) {
    const markerCost = utf8ByteLength(CHIEF_BUDGET_MARKER) + (recentHistory.length > 0 ? 1 : 0);
    if (markerCost <= inputBudget) {
      recentHistory.unshift(CHIEF_BUDGET_MARKER);
      inputBudget -= markerCost;
    }
  }
  let memoryText = recallContext ?? "";
  if (memoryText.length > 0) {
    const headerCost = utf8ByteLength("### Hub memory context\n");
    if (inputBudget <= headerCost) {
      memoryText = "";
    } else if (headerCost + utf8ByteLength(memoryText) > inputBudget) {
      const markerCost = utf8ByteLength(CHIEF_BUDGET_MARKER) + 1;
      const room = Math.max(0, inputBudget - headerCost - markerCost);
      memoryText = `${clipUtf8Bytes(memoryText, room)}\n${CHIEF_BUDGET_MARKER}`;
    }
    if (memoryText.length > 0) {
      inputBudget -= Math.min(inputBudget, headerCost + utf8ByteLength(memoryText));
      parts.push("", "### Hub memory context", memoryText);
    }
  }
  const sceneFactoryById = new Map<string, SceneFactoryIR>();
  for (const factory of live?.factories ?? []) sceneFactoryById.set(factory.id, factory);
  const facts: string[] = [];
  let factBytes = 0;
  let truncated = false;
  const pushFact = (line: string): boolean => {
    const next = facts.length === 0 ? line : `\n${line}`;
    const size = utf8ByteLength(next);
    if (factBytes + size > CHIEF_FACTS_MAX_BYTES) return false;
    facts.push(line);
    factBytes += size;
    return true;
  };
  const pushSection = (title: string, items: readonly string[]): void => {
    if (truncated) return;
    if (!pushFact(title)) {
      truncated = true;
      return;
    }
    if (items.length === 0) {
      if (!pushFact("(none)")) truncated = true;
      return;
    }
    for (const item of items) {
      if (!pushFact(item)) {
        truncated = true;
        break;
      }
    }
  };
  const factoryLines = factories.slice(0, 24).map((factory) => {
    const repos = sceneFactoryById.get(factory.id)?.repos ?? [];
    const repoLabel =
      repos.length === 0
        ? "(none)"
        : repos
            .slice(0, 12)
            .map((repo) => clipFactText(repo.displayName, 80))
            .join(", ");
    return `- id: ${factory.id} | name: ${clipFactText(factory.name, 120)} | repos: ${repoLabel}`;
  });
  pushSection("### Factories", factoryLines);
  pushSection(
    "### Pending Decisions",
    (live?.decisions ?? []).slice(0, 12).map((decision) => {
      const optionsText =
        decision.options.length === 0
          ? "(none)"
          : decision.options
              .map((option) => `${clipFactText(option.id, 40)}=${clipFactText(option.label, 80)}`)
              .join(", ");
      const meta = [
        clipFactText(decision.source ?? "outbox", 20),
        ...(decision.factoryId !== undefined ? [`factory: ${clipFactText(decision.factoryId, 80)}`] : []),
        ...(decision.targetAlias !== undefined ? [`@${clipFactText(decision.targetAlias, 80)}`] : []),
        ...(decision.bundleId !== undefined ? [`bundle: ${clipFactText(decision.bundleId, 80)}`] : []),
      ].join(" | ");
      return `- ${clipFactText(decision.id, 120)} | ${meta} | ${clipFactText(decision.title, 160)} | options: ${optionsText}`;
    }),
  );
  const unconfirmedAlarms = (live?.alarms ?? []).filter((alarm) => alarm.acknowledgedAt === null);
  pushSection(
    "### Unconfirmed Alarms",
    unconfirmedAlarms
      .slice(0, 12)
      .map(
        (alarm) =>
          `- ${clipFactText(alarm.alarmId, 120)} | factory: ${clipFactText(alarm.factoryId ?? "global", 80)} | ${clipFactText(alarm.reason, 200)}`,
      ),
  );
  pushSection(
    "### Machines",
    (live?.machines ?? [])
      .slice(0, 12)
      .map(
        (machine) =>
          `- ${clipFactText(machine.id, 80)} | ${clipFactText(machine.kind, 20)} | ${clipFactText(machine.status, 20)}`,
      ),
  );
  const roster = actors
    .filter((actor) => actor.alias !== undefined && actor.alias.length > 0)
    .sort((a, b) => ((a.alias ?? "") < (b.alias ?? "") ? -1 : (a.alias ?? "") > (b.alias ?? "") ? 1 : 0))
    .slice(0, 20)
    .map((actor) => {
      const extras: string[] = [];
      if (actor.factoryId !== undefined) extras.push(`factory: ${clipFactText(actor.factoryId, 80)}`);
      extras.push(`role: ${clipFactText(actor.role, 20)}`);
      if (actor.takingOver) extras.push("takingOver: true");
      if (actor.currentStep !== undefined) extras.push(`step: ${clipFactText(actor.currentStep, 120)}`);
      if (actor.prRef !== undefined) extras.push(`PR: ${clipFactText(actor.prRef, 80)}`);
      const duty = clipFactText(actor.duty ?? "", 120);
      const head = `- @${clipFactText(actor.alias ?? "", 80)} | ${actor.state} | ${actor.adoptionMode ?? "readonly_external"} |`;
      return `${head}${duty.length > 0 ? ` ${duty}` : ""} | ${extras.join(" | ")}`;
    });
  pushSection("### Live Foremen & Aliases", roster);
  pushSection(
    "### Recent Collaborations",
    [...(live?.recentExchanges ?? [])]
      .sort((a, b) => b.occurredAtMs - a.occurredAtMs)
      .slice(0, 10)
      .map(
        (exchange) =>
          `- ${clipFactText(exchange.fromAlias, 60)} -> ${clipFactText(exchange.toAlias, 60)} [${exchange.protocol}/${exchange.kind}]: ${clipFactText(exchange.summary, 160)}`,
      ),
  );
  if (truncated) pushFact(CHIEF_BUDGET_MARKER);
  if (facts.length > 0) parts.push("", ...facts);
  if (recentHistory.length > 0) {
    parts.push("", "### Recent chief conversation", ...recentHistory);
  }
  parts.push("", speakerLine);
  return parts.join("\n");
}

interface MstarPendingDecisionInfo {
  readonly id: string;
  readonly title: string;
  readonly prompt: string;
  readonly bundleId?: string;
  readonly key?: string;
  readonly revision?: string | number;
  readonly kind?: string;
  readonly supersedesDecisionId?: string;
  readonly deeplinkPath?: string;
  readonly primaryFile?: string;
  readonly options: readonly { readonly id: string; readonly label: string }[];
}

function deriveMstarDeeplinkPath(bundleId: string | undefined): string | undefined {
  if (bundleId === undefined) return undefined;
  for (const root of ["notes", "iterations", "evidence"] as const) {
    const prefix = `${root}:`;
    if (!bundleId.startsWith(prefix)) continue;
    const relPath = bundleId.slice(prefix.length).replace(/^\/+/, "");
    if (
      relPath.length === 0 ||
      relPath.includes("..") ||
      relPath.includes("\\") ||
      relPath.includes("?") ||
      relPath.includes("#")
    ) {
      return undefined;
    }
    return `/p/${root}/${relPath}`;
  }
  return undefined;
}

function reviewPendingList(review: Record<string, unknown> | null): readonly unknown[] {
  if (review === null) return [];
  if (Array.isArray(review.pendingDecisions)) return review.pendingDecisions;
  if (Array.isArray(review.pending)) return review.pending;
  if (Array.isArray(review.decisions)) return review.decisions;
  return [];
}

function readMstarPendingDecisions(
  snapshot: MstarStatusSnapshot | null,
): readonly MstarPendingDecisionInfo[] {
  if (snapshot === null) return [];
  const review = asRecord(snapshot.review);
  const pendingItems = reviewPendingList(review);
  if (pendingItems.length === 0) return [];
  const bundlesById = new Map<string, Record<string, unknown>>();
  if (review !== null && Array.isArray(review.bundles)) {
    for (const rawBundle of review.bundles) {
      const b = asRecord(rawBundle);
      if (b === null) continue;
      const bid = typeof b.bundleId === "string" ? nonEmptyText(b.bundleId) : undefined;
      if (bid !== undefined) bundlesById.set(bid, b);
    }
  }
  const out: MstarPendingDecisionInfo[] = [];
  for (const item of pendingItems) {
    const rec = asRecord(item);
    if (rec === null) continue;
    const bundleId = typeof rec.bundleId === "string" ? nonEmptyText(rec.bundleId) : undefined;
    const bundleRec = bundleId !== undefined ? bundlesById.get(bundleId) : undefined;
    const key =
      typeof rec.decisionKey === "string"
        ? nonEmptyText(rec.decisionKey)
        : typeof rec.key === "string"
          ? nonEmptyText(rec.key)
          : undefined;
    const idRaw = typeof rec.id === "string" ? nonEmptyText(rec.id) : undefined;
    const id = idRaw ?? (bundleId !== undefined && key !== undefined ? `${bundleId}::${key}` : undefined);
    if (id === undefined) continue;
    const revisionRaw = rec.targetRevision ?? rec.revision;
    const revision =
      typeof revisionRaw === "string" && revisionRaw.trim() !== ""
        ? revisionRaw.trim()
        : typeof revisionRaw === "number" && Number.isFinite(revisionRaw)
          ? revisionRaw
          : undefined;
    const kind = typeof rec.kind === "string" ? nonEmptyText(rec.kind) : undefined;
    const supersedesDecisionId = readPayloadString(rec, [
      "supersedesDecisionId",
      "supersedes_decision_id",
      "supersedes",
      "activeDecisionId",
      "latestDecisionId",
    ]);
    const deeplinkPath =
      (typeof rec.deeplinkPath === "string" ? nonEmptyText(rec.deeplinkPath) : undefined) ??
      (bundleRec !== undefined && typeof bundleRec.deeplinkPath === "string"
        ? nonEmptyText(bundleRec.deeplinkPath)
        : undefined) ??
      deriveMstarDeeplinkPath(bundleId);
    const primaryFile =
      (typeof rec.primaryFile === "string" ? nonEmptyText(rec.primaryFile) : undefined) ??
      (bundleRec !== undefined && typeof bundleRec.primaryFile === "string"
        ? nonEmptyText(bundleRec.primaryFile)
        : undefined);
    const options: { id: string; label: string }[] = [];
    if (Array.isArray(rec.options)) {
      for (const opt of rec.options) {
        const o = asRecord(opt);
        if (o === null) continue;
        const oid = typeof o.id === "string" ? nonEmptyText(o.id) : undefined;
        if (oid === undefined) continue;
        const label = typeof o.label === "string" && o.label.trim() !== "" ? o.label : oid;
        options.push({ id: oid, label });
      }
    }
    const title = typeof rec.title === "string" && rec.title.trim() !== "" ? rec.title.trim() : id;
    const prompt = typeof rec.prompt === "string" ? rec.prompt : "";
    out.push({
      id,
      title,
      prompt,
      ...(bundleId !== undefined ? { bundleId } : {}),
      ...(key !== undefined ? { key } : {}),
      ...(revision !== undefined ? { revision } : {}),
      ...(kind !== undefined ? { kind } : {}),
      ...(supersedesDecisionId !== undefined ? { supersedesDecisionId } : {}),
      ...(deeplinkPath !== undefined ? { deeplinkPath } : {}),
      ...(primaryFile !== undefined ? { primaryFile } : {}),
      options,
    });
  }
  return out;
}

function buildMstarDecideParams(input: {
  readonly bundle: string;
  readonly key: string;
  readonly revision: string | number;
  readonly optionId: string;
  readonly kind?: string;
  readonly note?: string;
  readonly supersedesDecisionId?: string;
}) {
  const isLock =
    input.kind === "lock" ||
    input.optionId === "lock-direction" ||
    input.optionId === "request-revision";
  const isChoice = input.kind === "choice";
  const action = isLock ? input.optionId : isChoice ? "select" : input.optionId;
  return {
    bundle: input.bundle,
    key: input.key,
    revision: input.revision,
    action,
    ...(!isLock ? { option: input.optionId } : {}),
    ...(input.note !== undefined ? { note: redact(input.note) } : {}),
    ...(input.supersedesDecisionId !== undefined
      ? { supersedes: input.supersedesDecisionId }
      : {}),
    humanConfirmed: true,
    source: "owner_click" as const,
  };
}

function countActiveWorkflows(execution: unknown): number {
  const rec = asRecord(execution);
  if (rec === null || rec.available === false) return 0;
  const entries = Array.isArray(rec.runs)
    ? rec.runs
    : Array.isArray(rec.workflows)
      ? rec.workflows
      : null;
  if (entries === null) return 0;
  let active = 0;
  for (const item of entries) {
    const wf = asRecord(item);
    if (wf === null) continue;
    if (wf.archived !== undefined && wf.archived !== null) continue;
    const status = typeof wf.status === "string" ? wf.status.toLowerCase() : "";
    if (TERMINAL_WORKFLOW_STATUSES[status] !== true) active += 1;
  }
  return active;
}

function countPendingBundles(review: unknown): number {
  const rec = asRecord(review);
  if (rec === null || !Array.isArray(rec.bundles)) return 0;
  let count = 0;
  for (const item of rec.bundles) {
    const bundle = asRecord(item);
    if (bundle === null) continue;
    if (typeof bundle.pendingCount === "number" && bundle.pendingCount > 0) count += 1;
  }
  return count;
}

function countPendingDecisions(review: unknown): number {
  return reviewPendingList(asRecord(review)).length;
}

const ACTOR_TAIL_DEFAULT_LINES = 40;
const ACTOR_TAIL_MAX_LINES = 200;
const ACTOR_TAIL_MAX_CHARS = 4_000;
const TAIL_ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;

function sanitizeActorTail(raw: string, lines: number): string {
  const plain = redact(raw.replace(TAIL_ANSI_RE, "").replace(/\r\n/g, "\n"));
  const kept = plain
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
    .slice(-lines)
    .map((line) => (line.length > 400 ? `${line.slice(0, 397)}...` : line));
  const joined = kept.join("\n");
  return joined.length > ACTOR_TAIL_MAX_CHARS
    ? joined.slice(joined.length - ACTOR_TAIL_MAX_CHARS)
    : joined;
}

function readPayloadString(
  payload: Record<string, unknown> | null,
  keys: readonly string[],
): string | undefined {
  if (payload === null) return undefined;
  const sources = [payload, asRecord(payload.payload)].filter(
    (item): item is Record<string, unknown> => item !== null,
  );
  for (const source of sources) {
    for (const key of keys) {
      const value = source[key];
      if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed.length > 0) return trimmed;
      }
    }
  }
  return undefined;
}

function readPayloadRevision(payload: Record<string, unknown> | null): string | number | undefined {
  if (payload === null) return undefined;
  const sources = [payload, asRecord(payload.payload)].filter(
    (item): item is Record<string, unknown> => item !== null,
  );
  for (const source of sources) {
    for (const key of ["targetRevision", "target_revision", "revision"]) {
      const value = source[key];
      if (typeof value === "string" && value.trim().length > 0) return value.trim();
      if (typeof value === "number" && Number.isFinite(value)) return value;
    }
  }
  return undefined;
}

const INTENT_FENCE_OPEN = /^[ \t]*(`{3,})[ \t]*mstar-intent[ \t]*$/;
const INTENT_FENCE_CLOSE = /^[ \t]*(`{3,})[ \t]*$/;

/** Removes every fenced `mstar-intent` block from the visible reply text. */
function stripIntentBlocks(text: string): string {
  const lines = text.split(/\r?\n/);
  const visible: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const open = INTENT_FENCE_OPEN.exec(lines[index] ?? "");
    if (!open) {
      visible.push(lines[index] ?? "");
      index += 1;
      continue;
    }
    const fenceLength = (open[1] ?? "").length;
    let next = index + 1;
    let closed = false;
    for (; next < lines.length; next += 1) {
      const close = INTENT_FENCE_CLOSE.exec(lines[next] ?? "");
      if (close && (close[1] ?? "").length >= fenceLength) {
        closed = true;
        break;
      }
    }
    index = closed ? next + 1 : lines.length;
  }
  return visible.join("\n").trim();
}

function build(options: Partial<SingleProcessHubOptions>): BuiltHub {
  const target = options.target;
  const resolveAssistantName = (): string =>
    normalizeAssistantName(options.assistantName?.() ?? "") ?? DEFAULT_ASSISTANT_NAME;
  if (target === undefined) throw new Error("SINGLE_PROCESS_HUB_TARGET_REQUIRED");
  const openDb = options.openDb ?? openHubStore;
  const now = options.now ?? Date.now;
  const hubStartedAt = now();
  const reasoner = options.reasoner ?? null;
  const pathsFor = options.pathsFor ?? ((factoryId: FactoryId) => factoryPaths(process.dataDir, factoryId));
  const makeDir =
    options.mkdir ??
    (async (path: string, mkdirOptions: { readonly recursive: boolean }): Promise<void> => {
      await mkdir(path, mkdirOptions);
    });
  const bus = createBus();
  let db: LeaseDb | null = null;
  const attentionGate = options.attentionGate ?? createAttentionGate({ bus, getDb: () => db, now });
  const scheduler = createSessionScheduler();
  const isInjectedHubMind = options.hubMind !== undefined || options.mindcore?.openHub !== undefined;
  const isInjectedFactoryMind =
    options.factoryMindFor !== undefined || options.mindcore?.openFactory !== undefined;
  let hubMindHandle: MindcoreHandlePort | null = options.hubMind ?? null;
  let hubMindClient: MindcoreClientPort | null = null;
  const cachedFactoryMinds = new Map<FactoryId, MindcoreHandlePort>();
  const factoryMindClients = new Map<FactoryId, MindcoreClientPort>();
  const openingFactoryMinds = new Map<FactoryId, Promise<void>>();
  let compactor: HandoffCompactor | null = null;
  const factoryExec =
    options.factoryExec === undefined
      ? createFactoryExec()
      : options.factoryExec ?? createFactoryExec({ native: null });
  const eventCoreEnabled = options.eventCore !== false;
  const inboxPollMs = Math.max(1, options.inboxPollMs ?? 250);
  const outboxPollMs = Math.max(1, options.outboxPollMs ?? 250);
  let hcLabelSyncEnabled = true;
  const capturingExternal = new Set<string>();
  const trackedDispatches = new Map<string, TrackedDispatch>();
  const resumeTokenByFrame = new WeakMap<ExternalBrainFrame, string>();
  const actorTelemetry = new Map<string, ActorTelemetryState>();
  const telemetryEntry = (key: string): ActorTelemetryState => {
    const existing = actorTelemetry.get(key);
    if (existing !== undefined) return existing;
    if (actorTelemetry.size >= MAX_TELEMETRY_KEYS) {
      const oldest = actorTelemetry.keys().next().value;
      if (oldest !== undefined) actorTelemetry.delete(oldest);
    }
    const created: ActorTelemetryState = { recentToolCalls: [] };
    actorTelemetry.set(key, created);
    return created;
  };
  const recordActorFrame = (key: string, frame: ExternalBrainFrame): void => {
    if (key.length === 0) return;
    const entry = telemetryEntry(key);
    if (frame.kind === "status") {
      const step = nonEmptyText(frame.detail) ?? nonEmptyText(frame.status);
      if (step !== undefined) entry.currentStep = step;
    } else if (frame.kind === "tool_call") {
      const index = entry.recentToolCalls.findIndex((call) => call.id === frame.callId);
      if (index >= 0) {
        entry.recentToolCalls[index] = { ...entry.recentToolCalls[index]!, name: frame.name };
      } else {
        entry.recentToolCalls.push({ id: frame.callId, name: frame.name, status: "pending" });
        if (entry.recentToolCalls.length > MAX_RECENT_TOOL_CALLS) entry.recentToolCalls.shift();
      }
    } else if (frame.kind === "tool_call_update") {
      const index = entry.recentToolCalls.findIndex((call) => call.id === frame.callId);
      const prior = index >= 0 ? entry.recentToolCalls[index] : undefined;
      const isError = frame.isError !== undefined ? frame.isError : prior?.isError;
      const exitCode = frame.exitCode !== undefined ? frame.exitCode : prior?.exitCode;
      const diff = frame.diff !== undefined ? frame.diff : prior?.diff;
      const next: SceneToolCallIR = {
        id: frame.callId,
        name: prior?.name ?? "",
        status: frame.status,
        ...(isError !== undefined ? { isError } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(diff !== undefined ? { diff } : {}),
      };
      if (index >= 0) entry.recentToolCalls[index] = next;
      else {
        entry.recentToolCalls.push(next);
        if (entry.recentToolCalls.length > MAX_RECENT_TOOL_CALLS) entry.recentToolCalls.shift();
      }
    }
    if (frame.usage !== undefined) {
      const usage = frame.usage;
      entry.usage = {
        inputTokens: usage.inputTokens ?? null,
        outputTokens: usage.outputTokens ?? null,
        cacheReadTokens: usage.cacheReadTokens ?? null,
        cacheWriteTokens: usage.cacheWriteTokens ?? null,
        reasoningTokens: usage.reasoningTokens ?? null,
        costUsd: usage.costUsd ?? null,
        contextWindowUsed: usage.contextWindowUsed ?? null,
        contextWindowSize: usage.contextWindowSize ?? null,
      };
    }
    const token = resumeTokenByFrame.get(frame);
    if (typeof token === "string" && token.length > 0) entry.resumeToken = token;
  };
  const recordResumeToken = (key: string, token: string | null | undefined): void => {
    if (key.length === 0 || typeof token !== "string" || token.length === 0) return;
    telemetryEntry(key).resumeToken = token;
  };
  const withActorTelemetry = (actor: SceneActorIR): SceneActorIR => {
    const entry =
      (actor.kind === "managed_orche" && actor.factoryId !== undefined
        ? actorTelemetry.get(actor.factoryId)
        : undefined) ??
      actorTelemetry.get(actor.id) ??
      actorTelemetry.get(actor.address);
    if (entry === undefined) return actor;
    const hasFields =
      entry.currentStep !== undefined ||
      entry.resumeToken !== undefined ||
      entry.usage !== undefined ||
      entry.recentToolCalls.length > 0;
    if (!hasFields) return actor;
    return {
      ...actor,
      ...(entry.currentStep !== undefined ? { currentStep: entry.currentStep } : {}),
      ...(entry.resumeToken !== undefined ? { resumeToken: entry.resumeToken } : {}),
      ...(entry.usage !== undefined ? { usage: entry.usage } : {}),
      ...(entry.recentToolCalls.length > 0 ? { recentToolCalls: [...entry.recentToolCalls] } : {}),
    };
  };
  const wrapBrainPort = (inner: ExternalBrainPort): ExternalBrainPort => ({
    ...inner,
    async openSession(request) {
      const opened = await inner.openSession(request);
      if (!opened.ok) return opened;
      const session = opened.value;
      const readResumeToken = (): string | null => {
        try {
          return session.resumeToken?.() ?? null;
        } catch {
          // Telemetry is observability-only; never abort the turn.
          return null;
        }
      };
      return {
        ok: true,
        value: {
          ...session,
          turn(prompt, onFrame, signal) {
            const token = readResumeToken();
            return session.turn(
              prompt,
              (frame) => {
                if (token !== null && token.length > 0) {
                  try {
                    resumeTokenByFrame.set(frame, token);
                  } catch {
                    // Telemetry is observability-only; never abort the turn.
                  }
                }
                onFrame(frame);
              },
              signal,
            );
          },
        },
      };
    },
  });
  const report = (label: string, cause: unknown): void => {
    const detail = cause instanceof Error ? cause.message : String(cause);
    console.error(redact(`hub: ${label}: ${detail}`));
  };
  const trackedDispatchForAddress = (address: string): TrackedDispatch | undefined => {
    for (const tracked of trackedDispatches.values()) {
      if (tracked.workerAddress === address) return tracked;
    }
    return undefined;
  };
  const factoryForAddress = async (address: string): Promise<string | null> => {
    const tracked = trackedDispatchForAddress(address);
    if (tracked !== undefined) return tracked.factoryId;
    const detailFn = factoryExec.getHcTerminalDetail;
    if (typeof detailFn === "function") {
      try {
        const detail = await detailFn.call(factoryExec, address);
        if (detail.ok) return nonEmptyText(detail.value.labels.factory_id) ?? null;
      } catch (cause) {
        report(`terminal detail failed for ${address}`, cause);
      }
    }
    return null;
  };
  const takingOverScopeFor = async (actorId: string): Promise<readonly string[]> => {
    const keys = new Set<string>([actorId]);
    for (const tracked of trackedDispatches.values()) {
      if (tracked.dispatchId === actorId || tracked.workerAddress === actorId) {
        keys.add(tracked.dispatchId);
        keys.add(tracked.factoryId);
      }
    }
    const detailFn = factoryExec.getHcTerminalDetail;
    if (typeof detailFn === "function") {
      try {
        const detail = await detailFn.call(factoryExec, actorId);
        if (detail.ok) {
          const factoryLabel = nonEmptyText(detail.value.labels.factory_id);
          const dispatchLabel = nonEmptyText(detail.value.labels.dispatch_id);
          if (factoryLabel !== undefined) keys.add(factoryLabel);
          if (dispatchLabel !== undefined) keys.add(dispatchLabel);
        }
      } catch (cause) {
        report(`taking-over scope lookup failed for ${actorId}`, cause);
      }
    }
    return [...keys];
  };
  const hcEvents: HcEventConsumer | null =
    options.hcEvents === null
      ? null
      : createHcEventConsumer({
          ...(options.hcEvents ?? {}),
          factoryExec,
          attentionGate,
          now,
          resolveFactoryForAddress:
            options.hcEvents?.resolveFactoryForAddress ?? ((address) => factoryForAddress(address)),
        });
  const externalSceneRefreshDebounceMs = Math.max(
    0,
    options.externalSceneRefreshDebounceMs ?? 250,
  );
  let externalSceneRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingExternalSceneEvent: {
    readonly kind: "actor_started" | "actor_blocked" | "actor_progressed";
    readonly actorId: string;
  } | null = null;
  const externalHcEvents: HcEventConsumer | null =
    eventCoreEnabled && options.externalExchangeCapture !== false
      ? createHcEventConsumer({
          factoryExec,
          unfiltered: true,
          now,
          onEvent: (event) => {
            const address = terminalActivityAddress(event);
            if (address !== null) {
              const sceneKind = classifyExternalSceneEvent(event);
              if (sceneKind !== null) scheduleExternalSceneRefresh(sceneKind, address);
            }
            if (!isTerminalActivityEvent(event)) return;
            if (address === null) return;
            void captureExternalExchanges(address).catch((cause) => {
              report(`external exchange capture failed for ${address}`, cause);
            });
          },
        })
      : null;
  const outboxTemplate: OutboxIngestTemplate | null =
    options.outboxIngest === null ? null : (options.outboxIngest ?? {});
  const outboxIngestors = new Map<FactoryId, OutboxIngestor>();
  const mountedRepos = new Map<string, AttachedRepo>();
  const repoFactories = new Map<string, string | null>();
  /** Populated by harness snapshot refreshes; absent entries fall back to outbox counts. */
  const harnessSummaryByFactory = new Map<string, SceneHarnessSummaryIR>();
  const reclaimProofs = new Map<string, ReclaimProofLike>();
  let store: Store = createStore();
  let episodes: ForemanEpisodeService | null = null;
  let port: ExternalBrainPort | null = null;
  let closeBrain: (() => Promise<void>) | null = null;
  let disposed = false;
  let mountFailure: string | null = null;
  let drained = false;
  let disposePromise: Promise<void> | null = null;
  let chiefSession: ExternalBrainSession | null = null;
  let chiefSessionOpening: Promise<ExternalBrainSession | null> | null = null;
  let desiredChiefModel: ExternalBrainModelPreference | null | undefined = undefined;
  let activeChiefModelKey: string | null = null;
  let latestRefusal: SceneRefusalNoticeIR | null = null;
  const recordRefusal = (refusal: {
    readonly code: ExternalBrainRefusalCode;
    readonly message: string;
    readonly retryable?: boolean;
    readonly promptDispatched?: boolean;
  }): void => {
    latestRefusal = {
      code: refusal.code,
      retryable: refusal.retryable ?? false,
      ...(refusal.promptDispatched !== undefined ? { promptDispatched: refusal.promptDispatched } : {}),
      message: refusal.message,
    };
  };
  let chiefInFlight = false;
  let chiefTurn: Promise<void> | null = null;
  let chiefTurnCounter = 0;
  let chiefSelectedFactoryId: FactoryId | null = null;
  let chiefAbort: AbortController | null = null;
  let mstarViewBridge: MstarViewBridge | null = null;
  interface FactoryRepoBridgeEntry {
    readonly factoryId: string;
    readonly repoHandle?: string;
    readonly bridge: MstarViewBridge;
  }
  const mstarViewBridges = new Map<string, FactoryRepoBridgeEntry>();
  const harnessSnapshotsByFactory = new Map<string, Map<string, MstarStatusSnapshot>>();
  const recordedViewDecisions = new Map<string, unknown>();
  const bridgeKeyFor = (factoryIdValue: string, repoHandle?: string): string =>
    repoHandle !== undefined && repoHandle.trim() !== ""
      ? `${factoryIdValue}::${repoHandle}`
      : `${factoryIdValue}::__default__`;
  const boundRepoHandlesForFactory = (factoryIdValue: string): readonly string[] => {
    if (options.mstarView?.repoHandle !== undefined && options.mstarView.repoHandle.trim() !== "") {
      return [options.mstarView.repoHandle];
    }
    return [...mountedRepos.values()]
      .filter((repo) => repoFactories.get(repo.repoHandle) === factoryIdValue)
      .map((repo) => repo.repoHandle)
      .sort();
  };
  const resolveFactoryRepoHandle = (factoryIdValue: string): string | undefined => {
    const bound = boundRepoHandlesForFactory(factoryIdValue);
    return bound.length > 0 ? bound[0] : undefined;
  };
  const applyHarnessSnapshot = (
    factoryIdValue: string,
    snapshot: MstarStatusSnapshot,
    repoKey?: string,
  ): void => {
    const key = repoKey !== undefined && repoKey.trim() !== "" ? repoKey : "__default__";
    let perRepo = harnessSnapshotsByFactory.get(factoryIdValue);
    if (perRepo === undefined) {
      perRepo = new Map<string, MstarStatusSnapshot>();
      harnessSnapshotsByFactory.set(factoryIdValue, perRepo);
    }
    perRepo.set(key, snapshot);
    let activeWorkflows = 0;
    let pendingBundleCount = 0;
    let pendingDecisionCount = 0;
    let updatedAtMs = snapshot.refreshedAt;
    let allSnapshot = true;
    for (const entry of perRepo.values()) {
      activeWorkflows += countActiveWorkflows(entry.execution);
      pendingBundleCount += countPendingBundles(entry.review);
      pendingDecisionCount += countPendingDecisions(entry.review);
      if (entry.refreshedAt > updatedAtMs) updatedAtMs = entry.refreshedAt;
      if (entry.source !== "snapshot") allSnapshot = false;
    }
    const prev = harnessSummaryByFactory.get(factoryIdValue);
    const next: SceneHarnessSummaryIR = {
      activeWorkflows,
      pendingBundleCount,
      pendingDecisionCount,
      updatedAtMs,
      source: allSnapshot ? "snapshot" : "fallback",
    };
    harnessSummaryByFactory.set(factoryIdValue, next);
    const prevPending = prev?.pendingDecisionCount ?? 0;
    if (pendingDecisionCount > prevPending) {
      emitSceneEvent({
        kind: "decision_requested",
        occurredAtMs: updatedAtMs,
        factoryId: factoryIdValue,
        count: pendingDecisionCount - prevPending,
        label: "harness decision pending",
      });
    }
    const changed =
      prev === undefined
        ? activeWorkflows > 0 || pendingBundleCount > 0 || pendingDecisionCount > 0
        : prev.activeWorkflows !== next.activeWorkflows ||
          prev.pendingBundleCount !== next.pendingBundleCount ||
          prev.pendingDecisionCount !== next.pendingDecisionCount ||
          prev.source !== next.source;
    if (changed) {
      emitSceneEvent({
        kind: "actor_progressed",
        occurredAtMs: updatedAtMs,
        factoryId: factoryIdValue,
        count: 1,
        label: "harness summary updated",
      });
    }
  };
  const ensureFactoryMstarViewBridgeForRepo = (
    factoryIdValue: string,
    repoHandle?: string,
  ): FactoryRepoBridgeEntry | null => {
    if (options.mstarView == null) return null;
    const key = bridgeKeyFor(factoryIdValue, repoHandle);
    const existing = mstarViewBridges.get(key);
    if (existing !== undefined) return existing;
    const isDefaultScope = factoryIdValue === "hub" || factoryIdValue === "global";
    if (repoHandle === undefined && !isDefaultScope) return null;
    const created = createMstarViewBridge({
      ...options.mstarView,
      factoryExec,
      now,
      ...(repoHandle !== undefined ? { repoHandle } : {}),
      resolveRepoHandle:
        options.mstarView.resolveRepoHandle ??
        (() => repoHandle ?? resolveFactoryRepoHandle(factoryIdValue)),
      recordedDecisions: recordedViewDecisions,
      onSnapshot: (snapshot) => {
        applyHarnessSnapshot(factoryIdValue, snapshot, repoHandle);
        options.mstarView?.onSnapshot?.(snapshot);
      },
    });
    const entry: FactoryRepoBridgeEntry = {
      factoryId: factoryIdValue,
      ...(repoHandle !== undefined ? { repoHandle } : {}),
      bridge: created,
    };
    mstarViewBridges.set(key, entry);
    return entry;
  };
  const ensureFactoryMstarViewBridges = (factoryIdValue: string): readonly FactoryRepoBridgeEntry[] => {
    if (options.mstarView == null) return [];
    const handles = boundRepoHandlesForFactory(factoryIdValue);
    if (handles.length === 0) {
      const def = ensureFactoryMstarViewBridgeForRepo(factoryIdValue, undefined);
      return def !== null ? [def] : [];
    }
    const entries: FactoryRepoBridgeEntry[] = [];
    for (const repoHandle of handles) {
      const entry = ensureFactoryMstarViewBridgeForRepo(factoryIdValue, repoHandle);
      if (entry !== null) entries.push(entry);
    }
    return entries;
  };
  const ensureFactoryMstarViewBridge = (
    factoryIdValue: string,
    repoHandle?: string,
  ): MstarViewBridge | null => {
    if (options.mstarView == null) return null;
    if (repoHandle !== undefined && repoHandle.trim() !== "") {
      return ensureFactoryMstarViewBridgeForRepo(factoryIdValue, repoHandle)?.bridge ?? null;
    }
    return ensureFactoryMstarViewBridges(factoryIdValue)[0]?.bridge ?? null;
  };
  /** Exact-factory (and optional repo) bridge for decisions; never guesses across factories. */
  const activeMstarViewBridge = (
    factoryIdValue?: string,
    repoHandle?: string,
  ): MstarViewBridge | null => {
    if (options.mstarView == null) return null;
    if (factoryIdValue !== undefined) {
      return ensureFactoryMstarViewBridge(factoryIdValue, repoHandle);
    }
    if (mstarViewBridge !== null) return mstarViewBridge;
    for (const entry of mstarViewBridges.values()) {
      if (entry.bridge.lastSnapshot() !== null) return entry.bridge;
    }
    return ensureMstarViewBridge() ?? ensureFactoryMstarViewBridge("hub");
  };
  const activeViewBridges = (): readonly {
    readonly bridge: MstarViewBridge;
    readonly factoryId?: string;
    readonly repoHandle?: string;
  }[] => {
    const entries: { bridge: MstarViewBridge; factoryId?: string; repoHandle?: string }[] = [];
    if (mstarViewBridge !== null) entries.push({ bridge: mstarViewBridge });
    for (const entry of mstarViewBridges.values()) {
      entries.push({
        bridge: entry.bridge,
        factoryId: entry.factoryId,
        ...(entry.repoHandle !== undefined ? { repoHandle: entry.repoHandle } : {}),
      });
    }
    return entries;
  };
  const resolveMstarDeeplink = (
    factoryIdValue: string,
    bundleId?: string,
  ): { readonly deeplinkPath: string; readonly file?: string; readonly repoHandle?: string } | null => {
    const candidates = [...mstarViewBridges.values()].filter(
      (entry) => entry.factoryId === factoryIdValue,
    );
    const list: readonly { readonly bridge: MstarViewBridge; readonly repoHandle?: string }[] =
      candidates.length > 0
        ? candidates
        : mstarViewBridge !== null
          ? [{ bridge: mstarViewBridge }]
          : [];
    for (const entry of list) {
      const review = asRecord(entry.bridge.lastSnapshot()?.review);
      const bundles = review !== null && Array.isArray(review.bundles) ? review.bundles : [];
      let matched: Record<string, unknown> | undefined;
      if (bundleId !== undefined) {
        for (const raw of bundles) {
          const b = asRecord(raw);
          if (b !== null && b.bundleId === bundleId) {
            matched = b;
            break;
          }
        }
      } else {
        for (const raw of bundles) {
          const b = asRecord(raw);
          if (b !== null && typeof b.pendingCount === "number" && b.pendingCount > 0) {
            matched = b;
            break;
          }
        }
        if (matched === undefined && bundles.length > 0) {
          matched = asRecord(bundles[0]) ?? undefined;
        }
      }
      if (matched !== undefined) {
        const matchedBundleId =
          typeof matched.bundleId === "string" ? nonEmptyText(matched.bundleId) : bundleId;
        const deeplinkPath =
          (typeof matched.deeplinkPath === "string"
            ? nonEmptyText(matched.deeplinkPath)
            : undefined) ?? deriveMstarDeeplinkPath(matchedBundleId);
        if (deeplinkPath !== undefined) {
          const file =
            typeof matched.primaryFile === "string"
              ? nonEmptyText(matched.primaryFile)
              : undefined;
          return {
            deeplinkPath,
            ...(file !== undefined ? { file } : {}),
            ...(entry.repoHandle !== undefined ? { repoHandle: entry.repoHandle } : {}),
          };
        }
      }
    }
    const derived = deriveMstarDeeplinkPath(bundleId);
    if (derived !== undefined) {
      const repoHandle = candidates.length === 1 ? candidates[0]!.repoHandle : undefined;
      return {
        deeplinkPath: derived,
        ...(repoHandle !== undefined ? { repoHandle } : {}),
      };
    }
    return null;
  };
  const resolveMstarViewRepoHandle = (): string | undefined => {
    if (options.mstarView?.repoHandle !== undefined && options.mstarView.repoHandle.trim() !== "") {
      return options.mstarView.repoHandle;
    }
    if (chiefSelectedFactoryId !== null) {
      for (const repo of mountedRepos.values()) {
        if (repoFactories.get(repo.repoHandle) === chiefSelectedFactoryId) {
          return repo.repoHandle;
        }
      }
    }
    const unbound = [...mountedRepos.values()].filter((repo) => {
      if (typeof repo.repoHandle !== "string" || repo.repoHandle.length === 0) return false;
      const binding = repoFactories.get(repo.repoHandle);
      return binding === null || binding === undefined;
    });
    return unbound.length === 1 ? unbound[0]!.repoHandle : undefined;
  };
  const ensureMstarViewBridge = (): MstarViewBridge | null => {
    if (options.mstarView == null) return null;
    if (mstarViewBridge !== null) return mstarViewBridge;
    const repoHandle = resolveMstarViewRepoHandle();
    if (repoHandle === undefined) return null;
    mstarViewBridge = createMstarViewBridge({
      ...options.mstarView,
      factoryExec,
      now,
      repoHandle,
      resolveRepoHandle: options.mstarView.resolveRepoHandle ?? resolveMstarViewRepoHandle,
      recordedDecisions: recordedViewDecisions,
    });
    return mstarViewBridge;
  };
  const sceneListeners = new Set<(event: SceneEventIR) => void>();
  const takingOverKeys = new Set<string>();
  const deferredInboxIds = new Set<string>();
  let noiseFilteredCount = 0;
  let outboxCursor = 0;
  let inboxTimer: ReturnType<typeof setInterval> | null = null;
  let outboxTimer: ReturnType<typeof setInterval> | null = null;
  let watchTimer: ReturnType<typeof setInterval> | null = null;
  let watchPump: Promise<void> | null = null;
  let inboxPump: Promise<void> | null = null;
  let outboxPump: Promise<void> | null = null;
  let sendChiefReport: ((text: string) => Promise<TurnAdmission>) | null = null;

  const resolveDataDir = (): string | null =>
    options.dataDir ?? appDataPaths(process.dataDir)?.dataDir ?? null;

  let mcpBinaryStatus: Promise<{ readonly available: boolean; readonly commandHint: string }> | null = null;
  const resolveMcpBinaryStatus = async (): Promise<{
    readonly available: boolean;
    readonly commandHint: string;
  }> => {
    if (mcpBinaryStatus !== null) return mcpBinaryStatus;
    mcpBinaryStatus = (async () => {
      const unavailable = { available: false, commandHint: "mstar-factory-mind mcp" } as const;
      const helper = factoryExec.resolveMcpBinary;
      const verify = async (path: string): Promise<string | null> => {
        if (typeof helper !== "function") return null;
        try {
          const resolved = await helper.call(factoryExec, { path });
          if (resolved.ok && typeof resolved.value.path === "string" && resolved.value.path.length > 0) {
            return resolved.value.path;
          }
        } catch {
          // Verification refusal falls through to unavailable.
        }
        return null;
      };
      const configured = nonEmptyText(options.mcpBinaryPath);
      if (configured !== undefined) {
        const verified = await verify(configured);
        return verified !== null ? { available: true, commandHint: `${verified} mcp` } : unavailable;
      }
      const envPath = nonEmptyText(process.env["MSTAR_FACTORY_MIND_BIN"]);
      if (envPath !== undefined) {
        const verified = await verify(envPath);
        return verified !== null ? { available: true, commandHint: `${verified} mcp` } : unavailable;
      }
      if (typeof helper === "function") {
        try {
          const resolved = await helper.call(factoryExec, {});
          if (resolved.ok && typeof resolved.value.path === "string" && resolved.value.path.length > 0) {
            return { available: true, commandHint: `${resolved.value.path} mcp` };
          }
        } catch {
          // No bundled companion sibling resolved.
        }
      }
      return unavailable;
    })();
    return mcpBinaryStatus;
  };
  // shortcut: Promise.withResolvers is absent from the configured lib target; upgrade: lib >= es2024.
  const waitForReadiness =
    options.readinessWait ??
    ((ms: number): Promise<void> =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));
  /** Composes the delivered task: original task + Mindcore summary + team guidance + MCP config. */
  const composeDispatchTask = async (
    factoryIdValue: FactoryId,
    binding: DispatchMindBinding,
    template: WorkTemplate,
    task: string,
  ): Promise<string> => {
    const sections: readonly string[] = [task, ""];
    const parts: string[] = [...sections, "---", "## Factory Mindcore 规矩/决策摘要（预算受限、已脱敏）"];
    let summaryText = "（当前不可用，未注入记忆摘要）";
    if (!cachedFactoryMinds.has(factoryIdValue) && options.factoryMindFor === undefined) {
      resolveFactoryMind(factoryIdValue);
      const pending = openingFactoryMinds.get(factoryIdValue);
      if (pending !== undefined) await pending.catch(() => undefined);
    }
    const mindHandle =
      cachedFactoryMinds.get(factoryIdValue) ??
      (options.factoryMindFor !== undefined ? options.factoryMindFor(factoryIdValue) : null);
    if (mindHandle !== null) {
      try {
        const recalled = await mindHandle.recallContext({
          query: task,
          maxBytes: DISPATCH_MIND_SUMMARY_MAX_BYTES,
        });
        if (recalled.ok) {
          const formatted = formatDispatchMindSummary(recalled.value);
          summaryText = formatted.length > 0 ? formatted : "（暂无已记录的规矩或决策）";
        } else {
          summaryText = `（读取失败：${recalled.code}，未注入记忆摘要）`;
        }
      } catch {
        summaryText = "（读取失败，未注入记忆摘要）";
      }
    }
    parts.push(summaryText, "");
    const dataDir = resolveDataDir();
    const prefs =
      dataDir === null
        ? null
        : await readPreferences(dataDir, options.preferencesIo).catch(() => null);
    parts.push(renderTeamDivisionGuidance(template, { modelPreference: prefs?.model ?? null }));
    const mcp = await resolveMcpBinaryStatus();
    if (mcp.available) {
      parts.push("", renderMcpGuidance(mcp.commandHint, binding));
    }
    return parts.join("\n");
  };

  const closeMindClient = async (client: MindcoreClientPort, label: string): Promise<void> => {
    try {
      const closed = await client.close();
      if (!closed.ok) report(`${label} close failed`, closed.code);
    } catch (cause) {
      report(`${label} close failed`, cause);
    }
  };

  const closeMindHandle = async (handle: MindcoreHandlePort, label: string): Promise<void> => {
    try {
      const closed = await handle.close();
      if (!closed.ok) report(`${label} close failed`, closed.code);
    } catch (cause) {
      report(`${label} close failed`, cause);
    }
  };

  type MindScopeInput =
    | { readonly kind: "hub"; readonly mindId: string; readonly label: string }
    | {
        readonly kind: "factory";
        readonly factoryId: FactoryId;
        readonly mindId: string;
        readonly label: string;
      };

  /**
   * Opens a short-lived `read_write` client, ensures the Mind/profile exists, runs one
   * write on a fresh handle, and closes handle + client in `finally`.
   */
  const borrowMindWrite = async <T>(
    scope: MindScopeInput,
    fn: (handle: MindcoreHandlePort) => Promise<MindcoreResult<T>>,
  ): Promise<MindcoreResult<T>> => {
    const dataDir = resolveDataDir();
    if (dataDir === null) {
      return { ok: false, code: "UNAVAILABLE", message: "Mindcore dataDir is unavailable." };
    }
    const runOnClient = async (
      client: MindcoreClientPort,
    ): Promise<MindcoreResult<T>> => {
      const ensured = await ensureMindForWrite(client, scope.mindId, scope.label);
      if (!ensured.ok) return ensured;
      const opened = await client.openMind(ensured.value);
      if (!opened.ok) return opened;
      try {
        return await fn(opened.value);
      } catch (cause) {
        return {
          ok: false,
          code: "INTERNAL_ERROR",
          message: cause instanceof Error ? cause.message : String(cause),
        };
      } finally {
        await opened.value.close();
      }
    };
    if (scope.kind === "hub") {
      const custom = options.mindcore?.writeHub;
      if (custom !== undefined) {
        const opened = await custom(dataDir);
        if (!opened.ok) return opened;
        try {
          return await runOnClient(opened.value);
        } finally {
          await closeMindClient(opened.value, "hub mind write client");
        }
      }
      const borrowed = await borrowMindcoreWrite(
        { dataDir, scope: { kind: "hub" }, tenant: "mstar-factory", principalId: "hub-chief" },
        runOnClient,
      );
      return borrowed.ok ? borrowed.value : borrowed;
    }
    const custom = options.mindcore?.writeFactory;
    if (custom !== undefined) {
      const opened = await custom(dataDir, scope.factoryId);
      if (!opened.ok) return opened;
      try {
        return await runOnClient(opened.value);
      } finally {
        await closeMindClient(opened.value, `factory mind write client ${scope.factoryId}`);
      }
    }
    const borrowed = await borrowMindcoreWrite(
      {
        dataDir,
        scope: { kind: "factory", factoryId: scope.factoryId },
        tenant: "mstar-factory",
        principalId: `factory:${scope.factoryId}`,
      },
      runOnClient,
    );
    return borrowed.ok ? borrowed.value : borrowed;
  };

  /** Wraps a non-exclusive read handle so every mutating method borrows `read_write` briefly. */
  const wrapBorrowingMindHandle = (
    scope: MindScopeInput,
    readHandle: MindcoreHandlePort,
  ): MindcoreHandlePort => {
    const write = <T>(fn: (handle: MindcoreHandlePort) => Promise<MindcoreResult<T>>) =>
      borrowMindWrite(scope, fn);
    const wrapped: MindcoreHandlePort = {
      mindId: readHandle.mindId,
      principalId: readHandle.principalId,
      recallContext: (request) => readHandle.recallContext(request),
      listProfileRecords: (options) => readHandle.listProfileRecords(options),
      capture: (request) => write((handle) => handle.capture(request)),
      review: (request) => write((handle) => handle.review(request)),
      absorb: (request) => write((handle) => handle.absorb(request)),
      adopt: (request) => write((handle) => handle.adopt(request)),
      issueGrant: (request) => write((handle) => handle.issueGrant(request)),
      listGrants: () => readHandle.listGrants(),
      revokeGrant: (grantId) => write((handle) => handle.revokeGrant(grantId)),
      startIngest: (request) => write((handle) => handle.startIngest(request)),
      ingestStep: (runId) => write((handle) => handle.ingestStep(runId)),
      ingestAnswer: (runId, reply) => write((handle) => handle.ingestAnswer(runId, reply)),
      ingestStatus: (runId) => readHandle.ingestStatus(runId),
      runContributions: (runId) => readHandle.runContributions(runId),
      knowledgeListPage: (options) => readHandle.knowledgeListPage(options),
      ...(typeof readHandle.profile === "function"
        ? { profile: () => readHandle.profile!() }
        : {}),
      ...(typeof readHandle.listCandidates === "function"
        ? { listCandidates: (request) => readHandle.listCandidates!(request) }
        : {}),
      ...(typeof readHandle.assembleMindFrame === "function"
        ? { assembleMindFrame: (request) => readHandle.assembleMindFrame!(request) }
        : {}),
      ...(typeof readHandle.supersedeKnowledge === "function"
        ? {
            supersedeKnowledge: (request) =>
              write((handle) =>
                typeof handle.supersedeKnowledge === "function"
                  ? handle.supersedeKnowledge(request)
                  : Promise.resolve({
                      ok: false as const,
                      code: "UNAVAILABLE" as const,
                      message: "Mindcore supersedeKnowledge is not available.",
                    }),
              ),
          }
        : {}),
      ...(typeof readHandle.revokeKnowledge === "function"
        ? {
            revokeKnowledge: (request) =>
              write((handle) =>
                typeof handle.revokeKnowledge === "function"
                  ? handle.revokeKnowledge(request)
                  : Promise.resolve({
                      ok: false as const,
                      code: "UNAVAILABLE" as const,
                      message: "Mindcore revokeKnowledge is not available.",
                    }),
              ),
          }
        : {}),
      ...(typeof readHandle.listRetiredKnowledge === "function"
        ? { listRetiredKnowledge: (options) => readHandle.listRetiredKnowledge!(options) }
        : {}),
      ...(typeof readHandle.knowledgeHistory === "function"
        ? { knowledgeHistory: (entryId) => readHandle.knowledgeHistory!(entryId) }
        : {}),
      ...(typeof readHandle.updateRecord === "function"
        ? {
            updateRecord: (request) =>
              write((handle) =>
                typeof handle.updateRecord === "function"
                  ? handle.updateRecord(request)
                  : Promise.resolve({
                      ok: false as const,
                      code: "UNAVAILABLE" as const,
                      message: "Mindcore updateRecord is not available.",
                    }),
              ),
          }
        : {}),
      ...(typeof readHandle.deleteRecord === "function"
        ? {
            deleteRecord: (request) =>
              write((handle) =>
                typeof handle.deleteRecord === "function"
                  ? handle.deleteRecord(request)
                  : Promise.resolve({
                      ok: false as const,
                      code: "UNAVAILABLE" as const,
                      message: "Mindcore deleteRecord is not available.",
                    }),
              ),
          }
        : {}),
      close: () => readHandle.close(),
    };
    return wrapped;
  };

  /**
   * Opens a long-lived non-exclusive read handle. On a fresh authority root the
   * read-only open fails, so bootstrap once with a short write borrow, then reopen.
   */
  const openReadMindHandle = async (
    scope: MindScopeInput,
    clientLabel: string,
  ): Promise<
    | { readonly ok: true; readonly client: MindcoreClientPort; readonly handle: MindcoreHandlePort }
    | { readonly ok: false; readonly code: MindcoreErrorCode; readonly stage: "open" | "handle" }
  > => {
    const dataDir = resolveDataDir();
    if (dataDir === null) {
      return { ok: false, code: "UNAVAILABLE", stage: "open" };
    }
    const openRead = (): Promise<MindcoreResult<MindcoreClientPort>> => {
      if (scope.kind === "hub") {
        return options.mindcore?.openHub !== undefined
          ? options.mindcore.openHub(dataDir)
          : openHubMindBridge(dataDir, "read_only");
      }
      return options.mindcore?.openFactory !== undefined
        ? options.mindcore.openFactory(dataDir, scope.factoryId)
        : openFactoryMindBridge(dataDir, scope.factoryId, "read_only");
    };
    let opened = await openRead();
    if (!opened.ok && !isInjectedHubMind && !isInjectedFactoryMind) {
      const seeded = await borrowMindWrite(scope, async () => ({ ok: true, value: undefined }));
      if (seeded.ok) opened = await openRead();
    }
    if (!opened.ok) return { ok: false, code: opened.code, stage: "open" };
    const client = opened.value;
    if (isInjectedHubMind || isInjectedFactoryMind) {
      // Injected test clients keep their historical ensure path (profile save included).
      const handleResult = await ensureMindHandle(client, scope.mindId, scope.label);
      if (!handleResult.ok) {
        await closeMindClient(client, clientLabel);
        return { ok: false, code: handleResult.code, stage: "handle" };
      }
      const hasWriteOpener =
        scope.kind === "hub"
          ? options.mindcore?.writeHub !== undefined
          : options.mindcore?.writeFactory !== undefined;
      return {
        ok: true,
        client,
        handle: hasWriteOpener ? wrapBorrowingMindHandle(scope, handleResult.value) : handleResult.value,
      };
    }
    const probe = await inspectMind(client, scope.mindId);
    if (!probe.ok) {
      await closeMindClient(client, clientLabel);
      return { ok: false, code: probe.code, stage: "handle" };
    }
    if (probe.value.needsCreate || probe.value.needsProfile) {
      const seeded = await borrowMindWrite(scope, async () => ({ ok: true, value: undefined }));
      if (!seeded.ok) {
        await closeMindClient(client, clientLabel);
        return { ok: false, code: seeded.code, stage: "handle" };
      }
    }
    const handleResult = await client.openMind(scope.mindId);
    if (!handleResult.ok) {
      await closeMindClient(client, clientLabel);
      return { ok: false, code: handleResult.code, stage: "handle" };
    }
    return {
      ok: true,
      client,
      handle: wrapBorrowingMindHandle(scope, handleResult.value),
    };
  };

  const openDefaultHubMind = async (): Promise<void> => {
    if (options.hubMind !== undefined) return;
    const dataDir = resolveDataDir();
    if (dataDir === null) return;
    let client: MindcoreClientPort | null = null;
    try {
      const result = await openReadMindHandle(
        { kind: "hub", mindId: "hub", label: "Hub Mind" },
        "hub mind client",
      );
      if (!result.ok) {
        report(
          result.stage === "open" ? "hub mind open failed" : "hub mind handle open failed",
          result.code,
        );
        return;
      }
      client = result.client;
      if (disposed) {
        await closeMindHandle(result.handle, "hub mind");
        await closeMindClient(client, "hub mind client");
        return;
      }
      hubMindClient = client;
      hubMindHandle = result.handle;
    } catch (cause) {
      report("hub mind open failed", cause);
      if (client !== null) await closeMindClient(client, "hub mind client");
    }
  };

  const openDefaultFactoryMind = (factoryIdValue: FactoryId): void => {
    if (options.factoryMindFor !== undefined) return;
    if (cachedFactoryMinds.has(factoryIdValue) || openingFactoryMinds.has(factoryIdValue)) return;
    const dataDir = resolveDataDir();
    if (dataDir === null) return;
    const task = (async (): Promise<void> => {
      let client: MindcoreClientPort | null = null;
      try {
        const scope: MindScopeInput = {
          kind: "factory",
          factoryId: factoryIdValue,
          mindId: `factory:${factoryIdValue}`,
          label: `Factory Mind ${factoryIdValue}`,
        };
        const result = await openReadMindHandle(scope, `factory mind client ${factoryIdValue}`);
        if (!result.ok) {
          report(
            result.stage === "open"
              ? `factory mind open failed for ${factoryIdValue}`
              : `factory mind handle open failed for ${factoryIdValue}`,
            result.code,
          );
          return;
        }
        client = result.client;
        if (disposed) {
          await closeMindHandle(result.handle, `factory mind ${factoryIdValue}`);
          await closeMindClient(client, `factory mind client ${factoryIdValue}`);
          return;
        }
        cachedFactoryMinds.set(factoryIdValue, result.handle);
        factoryMindClients.set(factoryIdValue, client);
      } catch (cause) {
        report(`factory mind open failed for ${factoryIdValue}`, cause);
        if (client !== null) await closeMindClient(client, `factory mind client ${factoryIdValue}`);
      } finally {
        openingFactoryMinds.delete(factoryIdValue);
      }
    })();
    openingFactoryMinds.set(factoryIdValue, task);
  };

  const recallChiefContext = async (text: string): Promise<string | null> => {
    const handle = hubMindHandle;
    if (handle === null) return null;
    try {
      const recalled = await handle.recallContext({ query: text });
      if (!recalled.ok) {
        report("hub chief recall failed", recalled.code);
        return null;
      }
      const formatted = formatChiefRecallContext(recalled.value);
      return formatted.length > 0 ? formatted : null;
    } catch (cause) {
      report("hub chief recall failed", cause);
      return null;
    }
  };

  const captureChiefReply = async (
    userText: string,
    replyText: string,
    turnId: string,
  ): Promise<void> => {
    if (replyText.trim().length === 0) return;
    // Only explicit rules/decisions/corrections/remember requests enter candidates.
    if (!isExplicitMemoryText(userText)) return;
    const handle = hubMindHandle;
    if (handle === null) return;
    try {
      const content = `user: ${userText}\nassistant: ${replyText}`;
      const captured = await handle.capture({
        content,
        kind: "conversation",
        sourceAnchor: { sourceId: `hub-chief:${turnId}`, start: 0, end: content.length },
      });
      if (!captured.ok) {
        report("hub chief capture failed", captured.code);
        return;
      }
      const candidateIds = extractCapturedCandidateIds(captured.value);
      const storeHandle = db;
      // Native listCandidates is authoritative; the shadow table is legacy fallback only.
      if (
        candidateIds.length > 0 &&
        storeHandle !== null &&
        typeof handle.listCandidates !== "function"
      ) {
        const createdAt = new Date(now()).toISOString();
        const summary = content.slice(0, 200);
        for (const candidateId of candidateIds) {
          insertHubMindCandidate(storeHandle, {
            candidateId,
            mindId: handle.mindId,
            summary,
            kind: "conversation",
            principal: handle.principalId,
            status: "pending",
            createdAt,
          });
        }
      }
    } catch (cause) {
      report("hub chief capture failed", cause);
    }
  };

  const reviewChiefCandidate = async (
    candidateId: string,
    action: "promote" | "drop",
  ): Promise<MindcoreResult<{ readonly candidateId: string; readonly status: "promoted" | "dropped" }>> => {
    const handle = hubMindHandle;
    if (handle === null) {
      return { ok: false, code: "UNAVAILABLE", message: "Hub Mind is not connected." };
    }
    try {
      const decision = action === "promote" ? "promote" : "drop";
      const res = await handle.review({ candidateId, decision });
      if (!res.ok) return { ok: false, code: res.code, message: res.message };
      const status = action === "promote" ? "promoted" : "dropped";
      const storeHandle = db;
      if (storeHandle !== null) setHubMindCandidateStatus(storeHandle, candidateId, status);
      return { ok: true, value: { candidateId, status } };
    } catch (cause) {
      return {
        ok: false,
        code: "INTERNAL_ERROR",
        message: cause instanceof Error ? cause.message : String(cause),
      };
    }
  };

  const absorbChiefCandidates = async (): Promise<ChiefAbsorbResult> => {
    const handle = hubMindHandle;
    if (handle === null) {
      return {
        ok: false,
        code: "UNAVAILABLE",
        message: "Hub Mind is not connected.",
        promoted: 0,
        promotedIds: [],
      };
    }
    const storeHandle = db;
    const promotedIds: string[] = [];
    try {
      const ids: string[] = [];
      const seen = new Set<string>();
      const native = await readNativeCandidates(handle, "pending");
      if (native !== null) {
        if (!native.ok) {
          report("hub chief absorb list failed", native.code);
          return {
            ok: false,
            code: native.code,
            message: native.message,
            promoted: 0,
            promotedIds: [],
          };
        }
        for (const candidate of native.value.candidates) {
          if (candidate.status !== "pending") continue;
          if (!seen.has(candidate.candidateId)) {
            seen.add(candidate.candidateId);
            ids.push(candidate.candidateId);
          }
        }
      } else {
        if (storeHandle === null) {
          return {
            ok: false,
            code: "UNAVAILABLE",
            message: "The Hub store is not mounted.",
            promoted: 0,
            promotedIds: [],
          };
        }
        for (const row of listHubMindCandidates(storeHandle, handle.mindId, "pending")) {
          if (!seen.has(row.candidate_id)) {
            seen.add(row.candidate_id);
            ids.push(row.candidate_id);
          }
        }
        const listed = await handle.listProfileRecords();
        if (!listed.ok) {
          report("hub chief absorb list failed", listed.code);
          return {
            ok: false,
            code: listed.code,
            message: listed.message,
            promoted: 0,
            promotedIds: [],
          };
        }
        for (const record of listed.value) {
          if (record.status !== "pending") continue;
          if (!seen.has(record.recordId)) {
            seen.add(record.recordId);
            ids.push(record.recordId);
          }
        }
      }
      for (const candidateId of ids) {
        const res = await handle.review({ candidateId, decision: "promote" });
        if (!res.ok) {
          return {
            ok: false,
            code: res.code,
            message: res.message,
            promoted: promotedIds.length,
            promotedIds,
          };
        }
        if (storeHandle !== null) setHubMindCandidateStatus(storeHandle, candidateId, "promoted");
        promotedIds.push(candidateId);
      }
      if (native !== null && native.value.truncated) {
        return {
          ok: false,
          code: "UNAVAILABLE",
          message: `待审候选分页超过单次归并上限（${CANDIDATE_LIST_MAX_PAGES} 页），本次仅归并前 ${promotedIds.length} 条，请稍后重试以继续。`,
          promoted: promotedIds.length,
          promotedIds,
        };
      }
      return { ok: true, promoted: promotedIds.length, promotedIds };
    } catch (cause) {
      return {
        ok: false,
        code: "INTERNAL_ERROR",
        message: cause instanceof Error ? cause.message : String(cause),
        promoted: promotedIds.length,
        promotedIds,
      };
    }
  };

  const emit = (event: ForemanEpisodeEvent): void => {
    try {
      bus.emit({ type: "foreman.episode", event });
    } catch (cause) {
      report("foreman episode emit failed", cause);
    }
  };

  const emitChiefTurn = (status: "completed" | "failed" | "cancelled"): void => {
    try {
      bus.emit({ type: "foreman.turn", factoryId: CHIEF_TURN_EVENT_FACTORY_ID, status });
    } catch (cause) {
      report("hub chief turn emit failed", cause);
    }
  };

  const emitSceneEvent = (input: SceneEventInput): void => {
    let event: SceneEventIR;
    try {
      event = toSceneEventIR(input);
    } catch (cause) {
      report("scene event emit failed", cause);
      return;
    }
    for (const listener of [...sceneListeners]) {
      try {
        listener(event);
      } catch (cause) {
        report("scene event listener failed", cause);
      }
    }
  };

  function classifyExternalSceneEvent(
    event: Readonly<Record<string, unknown>>,
  ): "actor_started" | "actor_blocked" | "actor_progressed" | null {
    let candidate: Readonly<Record<string, unknown>> = event;
    const method = typeof event.method === "string" ? event.method.trim().toLowerCase() : "";
    if (method === "snapshot" || method === "heartbeat") return null;
    if (
      method === "event" &&
      typeof event.params === "object" &&
      event.params !== null &&
      !Array.isArray(event.params)
    ) {
      candidate = event.params as Readonly<Record<string, unknown>>;
    }
    let rawType = "";
    for (const key of ["type", "event", "eventType", "kind"] as const) {
      const value = candidate[key];
      if (typeof value === "string" && value.trim().length > 0) {
        rawType = value.trim().toLowerCase();
        break;
      }
    }
    if (rawType.length === 0 || rawType === "snapshot" || rawType === "heartbeat") return null;
    const statusText =
      typeof candidate.status === "string"
        ? candidate.status.trim().toLowerCase()
        : typeof candidate.state === "string"
          ? candidate.state.trim().toLowerCase()
          : "";
    if (
      /start|create|spawn|open|restart|launch/.test(rawType) ||
      statusText === "started" ||
      statusText === "starting"
    ) {
      return "actor_started";
    }
    if (
      /block|fail|error|attention|wait/.test(rawType) ||
      statusText === "blocked" ||
      statusText === "failed" ||
      statusText === "waiting" ||
      statusText === "error"
    ) {
      return "actor_blocked";
    }
    if (/exit|finish|close|status|turn|remove|title|label|activity|stop|kill/.test(rawType)) {
      return "actor_progressed";
    }
    return null;
  }

  function scheduleExternalSceneRefresh(
    kind: "actor_started" | "actor_blocked" | "actor_progressed",
    actorId: string,
  ): void {
    if (disposed) return;
    if (
      pendingExternalSceneEvent === null ||
      kind === "actor_blocked" ||
      (kind === "actor_started" && pendingExternalSceneEvent.kind === "actor_progressed")
    ) {
      pendingExternalSceneEvent = { kind, actorId };
    }
    if (externalSceneRefreshTimer !== null) {
      clearTimeout(externalSceneRefreshTimer);
    }
    externalSceneRefreshTimer = setTimeout(() => {
      externalSceneRefreshTimer = null;
      const pending = pendingExternalSceneEvent;
      pendingExternalSceneEvent = null;
      if (disposed || pending === null) return;
      emitSceneEvent({
        kind: pending.kind,
        occurredAtMs: now(),
        actorId: pending.actorId,
      });
    }, externalSceneRefreshDebounceMs);
  }

  function terminalActivityAddress(event: Readonly<Record<string, unknown>>): string | null {
    let candidate: Readonly<Record<string, unknown>> = event;
    const method = typeof event.method === "string" ? event.method.trim().toLowerCase() : "";
    if (
      method === "event" &&
      typeof event.params === "object" &&
      event.params !== null &&
      !Array.isArray(event.params)
    ) {
      candidate = event.params as Readonly<Record<string, unknown>>;
    }
    for (const key of ["address", "terminal", "id"] as const) {
      const value = candidate[key];
      if (typeof value === "string" && value.trim().length > 0) return value.trim();
    }
    const data = candidate.data;
    if (typeof data === "object" && data !== null) {
      const record = data as Record<string, unknown>;
      for (const key of ["address", "terminal", "id"] as const) {
        const value = record[key];
        if (typeof value === "string" && value.trim().length > 0) return value.trim();
      }
    }
    return null;
  }

  async function captureExternalExchanges(address: string): Promise<void> {
    if (capturingExternal.has(address)) return;
    capturingExternal.add(address);
    try {
      if (trackedDispatchForAddress(address) !== undefined) return;
      if ((await factoryForAddress(address)) !== null) return;
      const handle = db;
      if (handle === null) return;
      const readTail = factoryExec.readHcTerminalTail;
      if (typeof readTail !== "function") return;
      const tail = await readTail.call(factoryExec, { address, lines: 120 });
      if (!tail.ok) return;
      const envelopes = parseHcEnvelopes(tail.value.text, { toAddr: address });
      if (envelopes.length === 0) return;
      const toIdentity = findActorIdentityForActor(handle, address);
      const toAlias = toIdentity?.alias ?? deriveActorAlias({ address });
      for (const envelope of envelopes) {
        const fromIdentity = findActorIdentityForActor(handle, envelope.fromAddr);
        const hintAlias =
          envelope.fromAliasHint !== undefined ? normalizeAlias(envelope.fromAliasHint) : "";
        const fromAlias =
          fromIdentity?.alias ??
          (hintAlias.length > 0 ? hintAlias : deriveActorAlias({ address: envelope.fromAddr }));
        const recorded = recordActorExchange(handle, {
          fromActorId: envelope.fromAddr,
          toActorId: address,
          fromAlias,
          toAlias,
          protocol: "hc_envelope",
          kind: envelope.kind,
          summary: envelope.summary,
          body: envelope.body,
          source: "hc_read",
          occurredAtMs: now(),
        });
        if (!recorded.inserted) continue;
        emitSceneEvent({
          kind: "exchange_observed",
          occurredAtMs: now(),
          actorId: envelope.fromAddr,
          relatedActorId: address,
          fromActorId: envelope.fromAddr,
          toActorId: address,
          exchangeId: recorded.record.id,
          exchangeKind: recorded.record.kind,
          protocol: "hc_envelope",
          label: recorded.record.summary,
        });
      }
    } finally {
      capturingExternal.delete(address);
    }
  }

  const unrefTimer = (timer: unknown): void => {
    if (typeof timer !== "object" || timer === null || !("unref" in timer)) return;
    const candidate = timer as { readonly unref?: unknown };
    if (typeof candidate.unref === "function") {
      candidate.unref();
    }
  };

  const onAlarm = (reason: string, factoryId?: string): void => {
    const handle = db;
    if (handle !== null) {
      try {
        const alarm = recordForemanAlarm(handle, {
          factoryId: factoryId ?? null,
          reason: redact(reason),
          now: now(),
        });
        bus.emit({ type: "foreman.alarm", alarm });
      } catch (cause) {
        report("foreman alarm record failed", cause);
      }
    }
    report("foreman alarm", reason);
  };

  /** Deterministic local ids for the next turn-driven intent of a factory/cell. */
  const nextIntentContext = (factoryIdValue: FactoryId, cellIdOverride?: string): IntentContext => {
    const handle = db;
    const cellId = cellIdOverride ?? options.intentCellId ?? "main";
    let attempt = 0;
    if (handle !== null) {
      for (const row of listIntentRows(handle, factoryIdValue)) {
        if (row.cellId !== cellId) continue;
        const parsed = parseDispatchId(row.dispatchId);
        if (parsed.kind === "legacy") continue;
        const parsedAttempt = Number(parsed.attemptNo);
        if (Number.isInteger(parsedAttempt) && parsedAttempt > attempt) attempt = parsedAttempt;
      }
    }
    const orderId = factoryIdValue;
    const attemptNo = attempt + 1;
    return {
      factoryId: factoryIdValue,
      orderId,
      cellId,
      attemptNo,
      dispatchId: formatDispatchId(factoryIdValue, orderId, cellId, attemptNo),
    };
  };

  const resolveFactoryMind = (factoryIdValue: FactoryId): MindcoreHandlePort | null => {
    const existing = cachedFactoryMinds.get(factoryIdValue);
    if (existing !== undefined) return existing;
    if (options.factoryMindFor !== undefined) {
      const opened = options.factoryMindFor(factoryIdValue);
      if (opened !== null) cachedFactoryMinds.set(factoryIdValue, opened);
      return opened;
    }
    // factoryMind stays synchronous: default opens run in the background and are cached.
    openDefaultFactoryMind(factoryIdValue);
    return cachedFactoryMinds.get(factoryIdValue) ?? null;
  };

  const episodeService = (handle: LeaseDb, brainPort: ExternalBrainPort): ForemanEpisodeService =>
    createForemanEpisodeService({
      db: handle,
      port: brainPort,
      target,
      now,
      intentRecoveryCutoffMs: hubStartedAt,
      emit,
      onAlarm,
      onFrame: (event) => {
        recordActorFrame(event.factoryId, event.frame);
        bus.emit({ type: "foreman.frame", factoryId: event.factoryId, frame: event.frame });
      },
      onTurnSettled: (event) => {
        bus.emit({ type: "foreman.turn", factoryId: event.factoryId, status: event.status });
        if (event.status === "completed" && event.reply !== undefined && event.reply.length > 0) {
          void handleTurnReply(event.factoryId, event.reply);
        }
      },
      handoffHeader: (factoryIdValue) => loadHandoffHeader(handle, factoryIdValue)?.headerText ?? null,
      ...(compactor === null
        ? {}
        : {
            onSoftWatermark: (info) => {
              compactor?.maybeCompact({
                sessionKey: info.factoryId,
                projectedBytes: info.projectedBytes,
                transcript: info.transcript,
                sourceSequence: info.sourceSequence,
              });
            },
          }),
      ...(options.sessionRequest === undefined ? {} : { sessionRequest: options.sessionRequest }),
    });

  const prepareFactory = async (factoryId: FactoryId): Promise<void> => {
    const paths = pathsFor(factoryId);
    if (paths === null) return;
    await makeDir(paths.root, { recursive: true });
    await makeDir(paths.workspace, { recursive: true });
    await makeDir(paths.mind, { recursive: true });
  };

  const stopEpisodes = async (): Promise<void> => {
    const current = episodes;
    if (current === null) return;
    try {
      await current.stop();
    } catch (cause) {
      report("episode stop failed", cause);
    } finally {
      drained = true;
    }
  };

  const parseEventPayload = (payloadJson: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(payloadJson) as unknown;
      return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };

  const summaryOfEvent = (event: HubInboxEvent): string | undefined => {
    const payload = parseEventPayload(event.payloadJson);
    if (payload !== null) {
      const summary = payload.summary;
      if (typeof summary === "string" && summary.trim().length > 0) return summary;
    }
    return undefined;
  };

  const NOISE_EVENT_TYPE_RE = /title|spinner|heartbeat|churn|cursor|resize|tick|progress\.spinner/i;
  const COLLABORATING_EVENT_TYPE_RE = /collaborat/i;
  const BLOCKED_EVENT_TYPE_RE = /blocked|error|alarm/i;
  const MAX_INBOX_EVENTS_PER_PUMP = 20;

  const flushAttentionGate = (force: boolean): void => {
    try {
      if (!force && !attentionGate.readyToFlush(now())) return;
      const flushed = attentionGate.flush(now());
      if (flushed.suppressedCount > 0) {
        noiseFilteredCount += flushed.suppressedCount;
        emitSceneEvent({
          kind: "noise_filtered",
          occurredAtMs: now(),
          count: flushed.suppressedCount,
          label: "attention gate suppressed",
        });
      }
      for (const projection of flushed.l0Projections) {
        emitSceneEvent({
          kind: NOISE_EVENT_TYPE_RE.test(projection.state) ? "noise_filtered" : "actor_progressed",
          occurredAtMs: projection.lastAt,
          factoryId: projection.factoryId,
          actorId: projection.nodeKey,
          count: projection.count,
          label: projection.summary ?? projection.state,
        });
      }
    } catch (cause) {
      report("attention gate flush failed", cause);
    }
  };

  const isTakingOver = (event: HubInboxEvent): boolean => {
    const keys = new Set<string>([event.sessionKey]);
    if (event.factoryId !== null) keys.add(event.factoryId);
    const payload = parseEventPayload(event.payloadJson);
    if (payload !== null) {
      for (const field of [
        "dispatchId",
        "dispatch_id",
        "address",
        "terminal",
        "workerAddress",
        "actorId",
        "actor_id",
      ]) {
        const value = payload[field];
        if (typeof value === "string" && value.length > 0) keys.add(value);
      }
    }
    for (const key of [...keys]) {
      for (const tracked of trackedDispatches.values()) {
        if (
          tracked.dispatchId === key ||
          tracked.factoryId === key ||
          tracked.workerAddress === key
        ) {
          keys.add(tracked.dispatchId);
          keys.add(tracked.factoryId);
          if (tracked.workerAddress !== undefined) keys.add(tracked.workerAddress);
        }
      }
    }
    for (const key of keys) {
      if (takingOverKeys.has(key)) return true;
    }
    return false;
  };

  const pumpInboxOnce = async (): Promise<void> => {
    if (disposed) return;
    const handle = db;
    if (handle === null) return;
    if (takingOverKeys.size === 0 && deferredInboxIds.size > 0) deferredInboxIds.clear();
    flushAttentionGate(false);
    for (let processed = 0; processed < MAX_INBOX_EVENTS_PER_PUMP; processed += 1) {
      if (disposed) return;
      const current = db;
      if (current === null) return;
      const event = claimNextInboxEvent(current, {
        now: now(),
        ...(deferredInboxIds.size > 0 ? { excludeEventIds: [...deferredInboxIds] } : {}),
      });
      if (event === null) return;
      try {
        const summary = summaryOfEvent(event);
        const label = summary ?? event.eventType;
        const factoryFields = event.factoryId !== null ? { factoryId: event.factoryId } : {};
        if (event.tier === "L0") {
          emitSceneEvent({
            kind: NOISE_EVENT_TYPE_RE.test(event.eventType) ? "noise_filtered" : "actor_progressed",
            occurredAtMs: now(),
            actorId: event.sessionKey,
            ...factoryFields,
            count: 1,
            label,
          });
        } else if (event.tier === "L1") {
          emitSceneEvent({
            kind: COLLABORATING_EVENT_TYPE_RE.test(event.eventType)
              ? "actors_collaborating"
              : "actor_progressed",
            occurredAtMs: now(),
            actorId: event.sessionKey,
            ...factoryFields,
            count: 1,
            label,
          });
        } else {
          emitSceneEvent({
            kind: BLOCKED_EVENT_TYPE_RE.test(event.eventType) ? "actor_blocked" : "decision_requested",
            occurredAtMs: now(),
            actorId: event.sessionKey,
            ...factoryFields,
            count: 1,
            label,
          });
          if (isTakingOver(event)) {
            releaseInboxEvent(current, event.eventId, event.claimToken ?? "", now());
            deferredInboxIds.add(event.eventId);
            continue;
          }
          if (event.factoryId !== null) {
            const currentEpisodes = episodes;
            if (currentEpisodes !== null) {
              const targetFactory = event.factoryId as FactoryId;
              const targetCell = wakeCellIdFor(event);
              try {
                void currentEpisodes
                  .wake({ factoryId: targetFactory, cellId: targetCell, event: "cell.ready" })
                  .catch((cause) => report(`episode wake failed for ${event.factoryId}`, cause));
              } catch (cause) {
                report(`episode wake failed for ${event.factoryId}`, cause);
              }
            }
          }
          if (
            port !== null &&
            !chiefInFlight &&
            !disposed &&
            !drained &&
            sendChiefReport !== null
          ) {
            void sendChiefReport(label).catch((cause) => report("hub chief report failed", cause));
          }
        }
        completeInboxEvent(current, event.eventId, event.claimToken ?? "", now());
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause);
        try {
          failInboxEvent(current, event.eventId, event.claimToken ?? "", {
            error: redact(detail),
            now: now(),
          });
        } catch (failCause) {
          report("inbox event fail mark failed", failCause);
        }
        report("inbox event processing failed", cause);
      }
    }
  };

  const initializeOutboxCursor = (handle: LeaseDb): void => {
    try {
      let max = outboxCursor;
      for (const card of readOutboxFromCursor(handle, 0, 1000)) {
        if (card.status !== "pending" && card.seq > max) max = card.seq;
      }
      outboxCursor = max;
    } catch (cause) {
      report("outbox cursor init failed", cause);
    }
  };

  const pumpOutboxOnce = async (): Promise<void> => {
    if (disposed) return;
    const handle = db;
    if (handle === null) return;
    try {
      const cards = readOutboxFromCursor(handle, outboxCursor, 50);
      for (const card of cards) {
        if (card.status !== "pending") {
          outboxCursor = Math.max(outboxCursor, card.seq);
          continue;
        }
        if (!markOutboxDelivered(handle, card.seq, now())) continue;
        outboxCursor = Math.max(outboxCursor, card.seq);
        emitSceneEvent({
          kind: "decision_requested",
          occurredAtMs: now(),
          ...(card.factoryId !== null ? { factoryId: card.factoryId } : {}),
          count: 1,
          label: card.conclusion,
        });
        try {
          bus.emit({
            type: "hub.outbox",
            seq: card.seq,
            cardId: card.cardId,
            tier: card.tier,
            status: "delivered",
          });
        } catch (cause) {
          report("hub outbox emit failed", cause);
        }
      }
    } catch (cause) {
      report("outbox pump failed", cause);
    }
  };

  const runInboxPump = (): void => {
    if (disposed || inboxPump !== null) return;
    inboxPump = (async () => {
      try {
        await pumpInboxOnce();
      } catch (cause) {
        report("inbox pump failed", cause);
      } finally {
        inboxPump = null;
      }
    })();
  };

  const runWatchPump = (): void => {
    if (disposed || watchPump !== null) return;
    watchPump = (async () => {
      try {
        for (const { bridge, factoryId: bridgeFactoryId, repoHandle: bridgeRepoHandle } of activeViewBridges()) {
          if (disposed) return;
          const drained = await bridge.drainWatch();
          if (drained.changedPaths.length === 0 && !drained.refreshed) continue;
          const snapshot = bridge.lastSnapshot();
          if (snapshot !== null && bridgeFactoryId !== undefined) {
            applyHarnessSnapshot(bridgeFactoryId, snapshot, bridgeRepoHandle);
          }
        }
      } catch (cause) {
        report("watch drain pump failed", cause);
      } finally {
        watchPump = null;
      }
    })();
  };

  const startWatchPump = (): void => {
    if (disposed || watchTimer !== null) return;
    const intervalMs = Math.max(1, options.inboxPollMs ?? 250);
    if (options.eventCore === false) {
      // Event-core-disabled hubs still poll watches while any bridge is registered.
      const tick = setInterval(runWatchPump, intervalMs);
      watchTimer = tick;
      unrefTimer(tick);
      return;
    }
    const tick = setInterval(runWatchPump, intervalMs);
    watchTimer = tick;
    unrefTimer(tick);
  };

  const stopWatchPump = (): void => {
    if (watchTimer !== null) {
      clearInterval(watchTimer);
      watchTimer = null;
    }
  };

  const runOutboxPump = (): void => {
    if (disposed || outboxPump !== null) return;
    outboxPump = (async () => {
      try {
        await pumpOutboxOnce();
      } catch (cause) {
        report("outbox pump failed", cause);
      } finally {
        outboxPump = null;
      }
    })();
  };

  const createFactoryOutboxIngestor = (factoryId: FactoryId): OutboxIngestor | null => {
    const template = outboxTemplate;
    if (template === null) return null;
    const outboxDir = pathsFor(factoryId)?.outbox ?? template.outboxDir;
    if (outboxDir === undefined || outboxDir.length === 0) return null;
    return createOutboxIngestor({
      ...template,
      factoryId,
      outboxDir,
      factoryExec,
      attentionGate,
      now,
      isDuplicate: (key) => {
        const handle = db;
        return handle !== null && hasInboxDedupeKey(handle, key);
      },
      onEnvelope: async (envelope) => {
        const handle = db;
        if (handle === null) return;
        try {
          const factory = store.listFactories().find((item) => item.id === factoryId);
          const fromActorId = `factory:${factoryId}`;
          const fromAlias = factory !== undefined ? redact(factory.name) : normalizeAlias(factoryId);
          const body = redact(envelope.summary);
          const recorded = recordActorExchange(handle, {
            fromActorId,
            toActorId: "hub-chief",
            fromAlias,
            toAlias: "chief",
            protocol: "outbox",
            kind: classifyExchangeKind(`${envelope.kind} ${envelope.summary}`),
            summary: summarizeExchange(body),
            body,
            source: "outbox",
            occurredAtMs: now(),
          });
          if (!recorded.inserted) return;
          emitSceneEvent({
            kind: "exchange_observed",
            occurredAtMs: now(),
            actorId: fromActorId,
            relatedActorId: "hub-chief",
            fromActorId,
            toActorId: "hub-chief",
            exchangeId: recorded.record.id,
            exchangeKind: recorded.record.kind,
            protocol: "outbox",
            label: recorded.record.summary,
          });
        } catch (cause) {
          report(`outbox exchange record failed for ${factoryId}`, cause);
        }
      },
    });
  };

  const startFactoryOutbox = async (factoryId: FactoryId): Promise<void> => {
    if (!eventCoreEnabled || disposed || outboxTemplate === null) return;
    if (outboxIngestors.has(factoryId)) return;
    const ingestor = createFactoryOutboxIngestor(factoryId);
    if (ingestor === null) return;
    try {
      await ingestor.start();
    } catch (cause) {
      report(`outbox ingestor start failed for ${factoryId}`, cause);
      try {
        await ingestor.stop();
      } catch (stopCause) {
        report(`outbox ingestor stop failed for ${factoryId}`, stopCause);
      }
      return;
    }
    if (disposed) {
      try {
        await ingestor.stop();
      } catch (cause) {
        report(`outbox ingestor stop failed for ${factoryId}`, cause);
      }
      return;
    }
    outboxIngestors.set(factoryId, ingestor);
  };

  const startEventCore = async (): Promise<void> => {
    if (!eventCoreEnabled || disposed) return;
    if (hcEvents !== null) {
      try {
        const started = await hcEvents.start();
        if (!started.ok) report("hc events start refused", started.code);
      } catch (cause) {
        report("hc events start failed", cause);
      }
    }
    if (externalHcEvents !== null) {
      try {
        const started = await externalHcEvents.start();
        if (!started.ok) report("external hc events start refused", started.code);
      } catch (cause) {
        report("external hc events start failed", cause);
      }
    }
    if (disposed) return;
    if (outboxTemplate !== null) {
      for (const factory of store.listFactories()) {
        if (disposed) return;
        await startFactoryOutbox(factory.id);
      }
    }
    const handle = db;
    if (handle !== null) initializeOutboxCursor(handle);
    if (disposed) return;
    if (inboxTimer === null) {
      inboxTimer = setInterval(runInboxPump, inboxPollMs);
      unrefTimer(inboxTimer);
    }
    if (outboxTimer === null) {
      outboxTimer = setInterval(runOutboxPump, outboxPollMs);
      unrefTimer(outboxTimer);
    }
  };

  const recoverTrackedDispatches = async (handle: LeaseDb): Promise<void> => {
    let persisted: TrackedDispatchRow[];
    try {
      persisted = listTrackedDispatches(handle);
    } catch (cause) {
      report("tracked dispatch recovery load failed", cause);
      return;
    }
    if (persisted.length === 0) return;
    const liveByDispatch = new Map<string, string>();
    const liveByFactory = new Map<string, string>();
    const liveRepoByDispatch = new Map<string, string>();
    const listAll = factoryExec.listAllHcTerminals;
    if (typeof listAll === "function") {
      try {
        const listed = await listAll.call(factoryExec);
        if (!listed.ok) {
          report("tracked dispatch recovery terminal listing refused", listed.code);
        } else {
          const detailFn = factoryExec.getHcTerminalDetail;
          for (const terminal of listed.value.terminals) {
            let labels: Readonly<Record<string, string>> = {};
            if (typeof detailFn === "function") {
              try {
                const detail = await detailFn.call(factoryExec, terminal.address);
                if (detail.ok) labels = detail.value.labels;
              } catch (cause) {
                report(`tracked dispatch recovery detail failed for ${terminal.address}`, cause);
              }
            }
            const dispatchId = nonEmptyText(labels.dispatch_id);
            if (dispatchId !== undefined) {
              liveByDispatch.set(dispatchId, terminal.address);
              const repoHint = nonEmptyText(labels.repo_handle) ?? nonEmptyText(labels.repoHandle);
              if (repoHint !== undefined) liveRepoByDispatch.set(dispatchId, repoHint);
            }
            const factoryLabel = nonEmptyText(labels.factory_id);
            if (
              dispatchId === undefined &&
              factoryLabel !== undefined &&
              labels.session_role === "orche" &&
              !liveByFactory.has(factoryLabel)
            ) {
              liveByFactory.set(factoryLabel, terminal.address);
            }
          }
        }
      } catch (cause) {
        report("tracked dispatch recovery terminal listing failed", cause);
      }
    }
    for (const row of persisted) {
      if (disposed) return;
      const matchedAddress = liveByDispatch.get(row.dispatchId) ?? liveByFactory.get(row.factoryId);
      const workerAddress = matchedAddress ?? row.workerAddress ?? undefined;
      const candidateHandles: string[] = [];
      const addCandidate = (value: string | undefined): void => {
        if (value !== undefined && !candidateHandles.includes(value)) {
          candidateHandles.push(value);
        }
      };
      addCandidate(liveRepoByDispatch.get(row.dispatchId));
      try {
        for (const mount of listRepoMounts(handle, row.factoryId)) {
          addCandidate(mount.repoHandle);
        }
      } catch (cause) {
        report("tracked dispatch recovery repo lookup failed", cause);
      }
      for (const [candidate, bound] of repoFactories) {
        if (bound === row.factoryId) addCandidate(candidate);
      }
      if (candidateHandles.length === 0) {
        report(`tracked dispatch recovery skipped for ${row.dispatchId}: no mounted repo`, row.factoryId);
        continue;
      }
      const parsedDispatch = parseDispatchId(row.dispatchId);
      const cellId = parsedDispatch.kind === "legacy" ? "main" : parsedDispatch.cellId;
      let openedWorktree: WorktreeInfo | null = null;
      let lastRefusalCode: FactoryExecCode | null = null;
      for (const repoHandle of candidateHandles) {
        try {
          const opened = await factoryExec.openWorktree({
            repoHandle,
            factoryId: row.factoryId,
            cellId,
          });
          if (opened.ok) {
            openedWorktree = opened.value;
            break;
          }
          lastRefusalCode = opened.code;
        } catch (cause) {
          report(`tracked dispatch recovery openWorktree failed for ${row.dispatchId}`, cause);
        }
      }
      if (openedWorktree === null) {
        if (lastRefusalCode !== null) {
          report(`tracked dispatch recovery openWorktree refused for ${row.dispatchId}`, lastRefusalCode);
        }
        continue;
      }
      try {
        upsertTrackedDispatch(handle, {
          dispatchId: row.dispatchId,
          factoryId: row.factoryId,
          worktreeHandle: openedWorktree.worktreeHandle,
          workerAddress: workerAddress ?? null,
          now: row.createdAt,
        });
        trackedDispatches.set(row.dispatchId, {
          factoryId: row.factoryId,
          dispatchId: row.dispatchId,
          worktreeHandle: openedWorktree.worktreeHandle,
          ...(workerAddress !== undefined ? { workerAddress } : {}),
        });
      } catch (cause) {
        report(`tracked dispatch recovery persist failed for ${row.dispatchId}`, cause);
      }
    }
  };

  const ready = (async (): Promise<void> => {
    let opened: LeaseDb | null;
    try {
      opened = await openDb();
    } catch (cause) {
      mountFailure = "SINGLE_PROCESS_HUB_OPEN_FAILED";
      report("SINGLE_PROCESS_HUB_OPEN_FAILED: the Hub store could not be opened", cause);
      return;
    }
    if (opened === null) return;
    if (disposed) {
      opened.close();
      return;
    }
    let brainPort: ExternalBrainPort;
    let closer: (() => Promise<void>) | null = null;
    if (options.brain != null) {
      brainPort = options.brain;
      closer = options.closeBrain ?? null;
    } else {
      try {
        const native = await AgentsHub.open();
        brainPort = createAgentsHubBrainPort(native);
        closer = () => native.close();
      } catch (cause) {
        mountFailure = "SINGLE_PROCESS_HUB_BRAIN_FAILED";
        report("SINGLE_PROCESS_HUB_BRAIN_FAILED: the brain could not be opened", cause);
        opened.close();
        return;
      }
    }
    if (disposed) {
      if (closer !== null) {
        try {
          await closer();
        } catch (cause) {
          report("brain close failed", cause);
        }
      }
      opened.close();
      return;
    }
    try {
      db = opened;
      const wrappedPort = wrapBrainPort(brainPort);
      port = wrappedPort;
      store = createStore(opened);
      ensureForemanAlarmSchema(opened);
      ensureIntentTables(opened);
      ensureRepoMountSchema(opened);
      ensureHubEventSchema(opened);
      ensureHubMindCandidateSchema(opened);
      ensureHandoffHeaderSchema(opened);
      ensureCanvasSurfaceSchema(opened);
      ensureActorCollabSchema(opened);
      ensureTakeoverSchema(opened);
      for (const key of loadTakeoverKeys(opened)) {
        takingOverKeys.add(key);
      }
      hcLabelSyncEnabled = isHcLabelSyncEnabled(
        await readPreferences(resolveDataDir(), options.preferencesIo),
      );
      reclaimExpiredInboxClaims(opened, now());
      const compactFn =
        options.handoffCompact ?? createDefaultHandoffCompactor({ brain: brainPort, target });
      compactor = createHandoffCompactor({
        db: opened,
        compact: compactFn,
        now,
        onError: (cause, sessionKey) => {
          report(`handoff compaction failed for ${sessionKey}`, cause);
        },
      });
      const persistedMounts = listRepoMounts(opened);
      if (persistedMounts.length > 0 && !disposed) {
        try {
          const rehydrated = await factoryExec.rehydrateRepos(
            persistedMounts.map(({ repoHandle, path }) => ({ repoHandle, path })),
          );
          if (!disposed) {
            if (!rehydrated.ok) {
              report("repo mount rehydrate failed", rehydrated.code);
            } else {
              const persistedFactoryByHandle = new Map(
                persistedMounts.map((mount) => [mount.repoHandle, mount.factoryId] as const),
              );
              for (const entry of rehydrated.value.results) {
                if (entry.status === "active") {
                  mountedRepos.set(entry.repoHandle, entry);
                  repoFactories.set(
                    entry.repoHandle,
                    persistedFactoryByHandle.get(entry.repoHandle) ?? null,
                  );
                } else if (entry.status === "timeout") {
                  // A timed-out probe is transient, not evidence that the mount is stale.
                  report("repo mount rehydrate timed out", entry.repoHandle);
                } else {
                  mountedRepos.delete(entry.repoHandle);
                  repoFactories.delete(entry.repoHandle);
                  deleteRepoMount(opened, entry.repoHandle);
                  report("repo mount stale", entry.repoHandle);
                }
              }
            }
          }
        } catch (cause) {
          report("repo mount rehydrate failed", cause);
        }
      }
      closeBrain = closer;
      episodes = episodeService(opened, wrappedPort);
    } catch (cause) {
      mountFailure = "SINGLE_PROCESS_HUB_MOUNT_FAILED";
      report("SINGLE_PROCESS_HUB_MOUNT_FAILED: the Hub runtime could not be mounted", cause);
      db = null;
      port = null;
      store = createStore();
      closeBrain = null;
      if (closer !== null) {
        try {
          await closer();
        } catch (closeCause) {
          report("brain close failed", closeCause);
        }
      }
      opened.close();
    }
    const mountedDb = db;
    if (mountedDb !== null && !disposed) {
      await startEventCore();
      if (!disposed) {
        await recoverTrackedDispatches(mountedDb);
      }
      if (!disposed) {
        await openDefaultHubMind();
        if (!disposed) {
          for (const factory of store.listFactories()) openDefaultFactoryMind(factory.id);
        }
        if (!disposed && options.mstarView != null) {
          void refreshProjectHarnessState().catch((cause) => {
            report("harness state refresh failed", cause);
          });
        }
      }
    }
  })();

  const drain = async (): Promise<void> => {
    await ready;
    drained = true;
    if (inboxTimer !== null) {
      clearInterval(inboxTimer);
      inboxTimer = null;
    }
    if (outboxTimer !== null) {
      clearInterval(outboxTimer);
      outboxTimer = null;
    }
    stopWatchPump();
    const pendingWatch = watchPump;
    if (pendingWatch !== null) {
      try {
        await pendingWatch;
      } catch (cause) {
        report("watch pump drain failed", cause);
      }
    }
    const pendingInbox = inboxPump;
    if (pendingInbox !== null) {
      try {
        await pendingInbox;
      } catch (cause) {
        report("inbox pump drain failed", cause);
      }
    }
    const pendingOutbox = outboxPump;
    if (pendingOutbox !== null) {
      try {
        await pendingOutbox;
      } catch (cause) {
        report("outbox pump drain failed", cause);
      }
    }
    const pendingChief = chiefTurn;
    if (pendingChief !== null) {
      try {
        await pendingChief;
      } catch (cause) {
        report("chief turn drain failed", cause);
      }
    }
    if (compactor !== null) {
      try {
        await compactor.waitForIdle();
      } catch (cause) {
        report("handoff compactor drain failed", cause);
      }
    }
    await stopEpisodes();
  };

  const resume = async (): Promise<void> => {
    await ready;
    if (disposed || !drained) return;
    const handle = db;
    const brainPort = port;
    if (episodes === null || handle === null || brainPort === null) return;
    try {
      episodes = episodeService(handle, brainPort);
      drained = false;
    } catch (cause) {
      report("episode resume failed", cause);
      return;
    }
    if (eventCoreEnabled) {
      if (inboxTimer === null) {
        inboxTimer = setInterval(runInboxPump, inboxPollMs);
        unrefTimer(inboxTimer);
      }
      if (outboxTimer === null) {
        outboxTimer = setInterval(runOutboxPump, outboxPollMs);
        unrefTimer(outboxTimer);
      }
      startWatchPump();
    }
  };

  const dispose = (): Promise<void> => {
    if (disposePromise !== null) return disposePromise;
    disposed = true;
    disposePromise = (async () => {
      await ready;
      if (inboxTimer !== null) {
        clearInterval(inboxTimer);
        inboxTimer = null;
      }
      if (outboxTimer !== null) {
        clearInterval(outboxTimer);
        outboxTimer = null;
      }
      stopWatchPump();
      const pendingWatch = watchPump;
      if (pendingWatch !== null) {
        try {
          await pendingWatch;
        } catch (cause) {
          report("watch pump drain failed", cause);
        }
      }
      const pendingInbox = inboxPump;
      if (pendingInbox !== null) {
        try {
          await pendingInbox;
        } catch (cause) {
          report("inbox pump drain failed", cause);
        }
      }
      const pendingOutbox = outboxPump;
      if (pendingOutbox !== null) {
        try {
          await pendingOutbox;
        } catch (cause) {
          report("outbox pump drain failed", cause);
        }
      }
      await stopEpisodes();
      const chief = chiefSession;
      chiefSession = null;
      chiefInFlight = false;
      if (chief !== null) {
        try {
          chief.cancel();
        } catch (cause) {
          report("chief session cancel failed", cause);
        }
        try {
          await chief.close();
        } catch (cause) {
          report("chief session close failed", cause);
        }
      }
      if (hcEvents !== null) {
        try {
          await hcEvents.stop();
        } catch (cause) {
          report("hc events stop failed", cause);
        }
      }
      if (externalSceneRefreshTimer !== null) {
        clearTimeout(externalSceneRefreshTimer);
        externalSceneRefreshTimer = null;
      }
      pendingExternalSceneEvent = null;
      if (externalHcEvents !== null) {
        try {
          await externalHcEvents.stop();
        } catch (cause) {
          report("external hc events stop failed", cause);
        }
      }
      for (const [factoryIdValue, ingestor] of [...outboxIngestors.entries()]) {
        outboxIngestors.delete(factoryIdValue);
        try {
          await ingestor.stop();
        } catch (cause) {
          report(`outbox ingestor stop failed for ${factoryIdValue}`, cause);
        }
      }
      if (mstarViewBridge !== null) {
        try {
          await mstarViewBridge.dispose();
        } catch (cause) {
          report("mstar view bridge dispose failed", cause);
        }
        mstarViewBridge = null;
      }
      for (const [key, entry] of [...mstarViewBridges.entries()]) {
        mstarViewBridges.delete(key);
        try {
          await entry.bridge.dispose();
        } catch (cause) {
          report(`mstar view bridge dispose failed for ${key}`, cause);
        }
      }
      harnessSnapshotsByFactory.clear();
      try {
        await scheduler.drain();
      } catch (cause) {
        report("scheduler drain failed", cause);
      }
      if (compactor !== null) {
        const currentCompactor = compactor;
        compactor = null;
        try {
          await currentCompactor.waitForIdle();
        } catch (cause) {
          report("handoff compactor drain failed", cause);
        }
      }
      try {
        attentionGate.flush(now());
      } catch (cause) {
        report("attention gate flush failed", cause);
      }
      for (const [factoryIdValue, mindHandle] of [...cachedFactoryMinds.entries()]) {
        cachedFactoryMinds.delete(factoryIdValue);
        await closeMindHandle(mindHandle, `factory mind ${factoryIdValue}`);
      }
      for (const [factoryIdValue, client] of [...factoryMindClients.entries()]) {
        factoryMindClients.delete(factoryIdValue);
        await closeMindClient(client, `factory mind client ${factoryIdValue}`);
      }
      if (hubMindHandle !== null) {
        const handle = hubMindHandle;
        hubMindHandle = null;
        await closeMindHandle(handle, "hub mind");
      }
      if (hubMindClient !== null) {
        const client = hubMindClient;
        hubMindClient = null;
        await closeMindClient(client, "hub mind client");
      }
      const closer = closeBrain;
      closeBrain = null;
      if (closer !== null) {
        try {
          await closer();
        } catch (cause) {
          report("brain close failed", cause);
        }
      }
      port = null;
      const handle = db;
      db = null;
      if (handle !== null) {
        try {
          handle.close();
        } catch (cause) {
          report("store close failed", cause);
        }
      }
    })();
    return disposePromise;
  };

  const SUPPORTED_DIRECT_ENGINES_TEXT = "codex、claude、opencode、dsh、pi、omp";
  const UNSUPPORTED_WORKER_PROFILE_MESSAGE =
    `当前引擎不支持直接派活。支持直派的引擎：${SUPPORTED_DIRECT_ENGINES_TEXT}；也可在「团队分工」配置驱动引擎或终端 .md 模板后再试。`;

  const loadStoredTemplates = async (): Promise<readonly WorkTemplate[]> =>
    (options.readWorkTemplates
      ? await options.readWorkTemplates()
      : await readWorkTemplatesFile(
          options.workTemplatesPath ?? appDataPaths(process.dataDir)?.workTemplates ?? "",
        )) ?? [];

  const resolveTemplateDispatchFallback = async (): Promise<{
    readonly workerProfile: WorkerProfile;
    readonly templateName?: string;
  } | null> => {
    let templates: readonly WorkTemplate[];
    try {
      templates = await loadStoredTemplates();
    } catch {
      return null;
    }
    for (const item of templates) {
      const explicitTemplateName = nonEmptyText(item.templateName);
      if (explicitTemplateName !== undefined) {
        const candidate = item.roleEngines.foreman ?? item.defaultEngine;
        return {
          workerProfile: isWorkerProfile(candidate) ? candidate : "omp",
          templateName: explicitTemplateName,
        };
      }
      const foremanEngine = item.roleEngines.foreman;
      if (isWorkerProfile(foremanEngine)) {
        return { workerProfile: foremanEngine };
      }
    }
    return null;
  };

  const matchRepoFromTask = (
    candidates: readonly AttachedRepo[],
    task: string,
  ): AttachedRepo | null => {
    const haystack = task.toLowerCase();
    if (haystack.trim().length === 0) return null;
    const matches = candidates.filter((repo) => {
      const display = repo.displayName.trim().toLowerCase();
      const handle = repo.repoHandle.trim().toLowerCase();
      return (
        (display.length > 0 && haystack.includes(display)) ||
        (handle.length > 0 && haystack.includes(handle))
      );
    });
    return matches.length === 1 ? (matches[0] ?? null) : null;
  };

  const dispatchIntent = async (
    factoryIdValue: FactoryId,
    context: IntentDispatchContext,
    text: string,
  ): Promise<IntentDispatchOutcome> => {
    await ready;
    const handle = db;
    if (handle === null) return { ok: false, code: "IO_FAILED" };
    ensureIntentTables(handle);
    const localContext: IntentContext = { ...context, factoryId: factoryIdValue };
    let dispatchFailure: FactoryExecCode | null = null;
    let dispatchFailureMessage: string | undefined;
    const fail = (code: FactoryExecCode): IntentReceipt => {
      dispatchFailure = code;
      return { ok: false, code };
    };
    const dispatch = async (intent: ForemanIntent, ctx: IntentContext): Promise<IntentReceipt> => {
      // Only a dispatch intent reaches the worktree/worker port; other actions are recorded only.
      if (intent.action !== "dispatch") return { ok: true };
      let created: WorktreeInfo | null = null;
      let startedSession: RunSessionResult | null = null;
      // A failure after start kills the spawned terminal, then removes the fresh worktree.
      const cleanup = async (): Promise<void> => {
        const session = startedSession;
        startedSession = null;
        if (session !== null) {
          try {
            const killed = await factoryExec.killWorker({
              address: session.address,
              expectedFactoryId: ctx.factoryId,
              expectedCellId: ctx.cellId,
              expectedDispatchId: ctx.dispatchId,
            });
            if (!killed.ok) report(`dispatch orphan kill refused for ${session.address}`, killed.code);
          } catch (cause) {
            report(`dispatch orphan kill failed for ${session.address}`, cause);
          }
        }
        if (created === null) return;
        const worktree = created;
        created = null;
        try {
          await factoryExec.removeWorktree({
            worktreeHandle: worktree.worktreeHandle,
            expectIdentity: worktree.identity,
          });
        } catch {
          // The original refusal is reported; a cleanup refusal leaves the worktree for 回收.
        }
      };
      try {
        if (!isWorkerProfile(context.workerProfile)) {
          dispatchFailureMessage = UNSUPPORTED_WORKER_PROFILE_MESSAGE;
          return fail("WORKER_PROFILE_UNSUPPORTED");
        }
        const requested = context.worktreeRequest;
        let repoHandle = context.repoHandle ?? requested?.repoHandle;
        if (repoHandle === undefined) {
          const mounted = [...mountedRepos.values()];
          const boundCandidates = mounted.filter(
            (repo) => repoFactories.get(repo.repoHandle) === ctx.factoryId,
          );
          if (boundCandidates.length > 1) {
            const matched = matchRepoFromTask(boundCandidates, intent.task);
            if (matched !== null) {
              repoHandle = matched.repoHandle;
            } else {
              const names = boundCandidates
                .map((repo) => repo.displayName || repo.repoHandle)
                .join("、");
              dispatchFailureMessage = `当前项目挂载了多个仓库（${names}），请在指令中明确指定目标仓库后再派活。`;
              return fail("INVALID_INPUT");
            }
          } else if (boundCandidates.length === 1) {
            repoHandle = boundCandidates[0]!.repoHandle;
          } else {
            const unboundCandidates = mounted.filter((repo) => {
              const bound = repoFactories.get(repo.repoHandle);
              return bound === null || bound === undefined;
            });
            if (unboundCandidates.length === 0) return fail("REPO_NOT_ATTACHED");
            // Guessing among several unbound repositories could target the wrong one.
            if (unboundCandidates.length > 1) {
              const matched = matchRepoFromTask(unboundCandidates, intent.task);
              if (matched !== null) {
                repoHandle = matched.repoHandle;
              } else {
                const names = unboundCandidates
                  .map((repo) => repo.displayName || repo.repoHandle)
                  .join("、");
                dispatchFailureMessage = `当前有多个未绑定仓库（${names}），请在指令中明确指定目标仓库后再派活。`;
                return fail("INVALID_INPUT");
              }
            } else {
              repoHandle = unboundCandidates[0]!.repoHandle;
            }
          }
        }
        const baseRef = context.baseRef ?? requested?.baseRef;
        const charterText = context.charterText ?? requested?.charterText;
        const worktree = await factoryExec.createWorktree({
          repoHandle,
          factoryId: ctx.factoryId,
          cellId: ctx.cellId,
          ...(baseRef !== undefined ? { baseRef } : {}),
          ...(charterText !== undefined ? { charterText } : {}),
        });
        if (!worktree.ok) return fail(worktree.code);
        created = worktree.value;
        const head = await factoryExec.worktreeHead(created.worktreeHandle);
        if (!head.ok) {
          await cleanup();
          return fail(head.code);
        }
        const worktreeHandle = created.worktreeHandle;
        const storedTemplates = await loadStoredTemplates();
        const hasStoredTemplates = storedTemplates.length > 0;
        const defaultTemplateForProfile: WorkTemplate = {
          ...DEFAULT_WORK_TEMPLATE,
          defaultEngine: context.workerProfile,
          roleEngines: {
            ...DEFAULT_WORK_TEMPLATE.roleEngines,
            foreman: context.workerProfile,
          },
        };
        const requestedTemplateName = nonEmptyText(context.templateName);
        const template: WorkTemplate = hasStoredTemplates
          ? requestedTemplateName !== undefined
            ? (storedTemplates.find(
                (item) =>
                  item.templateName === requestedTemplateName ||
                  item.name === requestedTemplateName ||
                  item.id === requestedTemplateName,
              ) ?? storedTemplates[0] ?? defaultTemplateForProfile)
            : (storedTemplates[0] ?? defaultTemplateForProfile)
          : defaultTemplateForProfile;

        let binding: {
          readonly authorityRoot: string;
          readonly journalDir: string;
          readonly tenant: string;
          readonly mindId: string;
          readonly principalId: string;
        } | null;
        if (options.mindcoreBindingFor !== undefined) {
          binding = options.mindcoreBindingFor(ctx.factoryId as FactoryId, ctx.dispatchId);
        } else {
          const dataDir = options.dataDir ?? appDataPaths(process.dataDir)?.dataDir ?? null;
          if (dataDir === null) {
            await cleanup();
            return fail("INVALID_INPUT");
          }
          const dirs = resolveMindDirectory(dataDir, { kind: "factory", factoryId: ctx.factoryId });
          if (!dirs.ok) {
            await cleanup();
            return fail("INVALID_INPUT");
          }
          const mindId =
            resolveFactoryMind(ctx.factoryId as FactoryId)?.mindId ?? `factory:${ctx.factoryId}`;
          binding = {
            authorityRoot: dirs.value.mindDir,
            journalDir: dirs.value.journalDir,
            tenant: "mstar-factory",
            mindId,
            principalId: `factory:${ctx.factoryId}:${ctx.dispatchId}`,
          };
        }
        if (binding === null) {
          await cleanup();
          return fail("INVALID_INPUT");
        }
        const composedTask = await composeDispatchTask(
          ctx.factoryId as FactoryId,
          binding,
          template,
          intent.task,
        );
        // Template runs own initial delivery of composedTask in the template spec; first_message.sent verifies it.
        const templateMode = typeof template.templateName === "string" && template.templateName.trim().length > 0;

        const built = buildMultiOrcheLaunchSpecs({
          factoryId: ctx.factoryId,
          template,
          mindcore: {
            authorityRoot: binding.authorityRoot,
            journalDir: binding.journalDir,
            tenant: binding.tenant,
            mindId: binding.mindId,
          },
          instances: [
            {
              ...(context.workerName !== undefined ? { name: context.workerName } : {}),
              ...(context.parentAddress !== undefined ? { parentAddress: context.parentAddress } : {}),
              ...(hasStoredTemplates ? {} : { engine: context.workerProfile }),
              principalId: binding.principalId,
              orderId: ctx.orderId,
              cellId: ctx.cellId,
              dispatchId: ctx.dispatchId,
              attemptNo: ctx.attemptNo,
              task: templateMode ? composedTask : intent.task,
              repoHandle,
              worktreeHandle,
            },
          ],
        });
        if (!built.ok) {
          await cleanup();
          return fail("INVALID_INPUT");
        }
        const runSession = factoryExec.runSession;
        if (runSession === undefined) {
          await cleanup();
          return fail("IO_FAILED");
        }
        let workerResult: RunSessionResult | null = null;
        for (const spec of built.specs) {
          const session = await runSession(spec);
          if (!session.ok) {
            await cleanup();
            return fail(session.code);
          }
          startedSession = session.value;
          const isTemplateRun =
            session.value.isTemplateRun || session.value.mode === "template";
          if (isTemplateRun) {
            if (!verifyInitialDispatch(session.value, true).ok) {
              await cleanup();
              return fail("IO_FAILED");
            }
          } else {
            const profile = session.value.profile ?? spec.workerProfile ?? "omp";
            const waitMs = resolveReadinessWaitMs(profile, session.value.readyWaitMs);
            hcEvents?.registerPendingReadiness({
              address: session.value.address,
              profile,
              startedAt: now(),
              waitMs,
            });
            await waitForReadiness(waitMs);
            const sent = await factoryExec.sendToWorker({
              address: session.value.address,
              expectedFactoryId: ctx.factoryId,
              expectedDispatchId: ctx.dispatchId,
              text: composedTask,
            });
            if (!sent.ok) {
              await cleanup();
              return fail(sent.code);
            }
            if (!verifyInitialDispatch(sent.value, false).ok) {
              await cleanup();
              return fail("IO_FAILED");
            }
          }
          trackedDispatches.set(ctx.dispatchId, {
            factoryId: ctx.factoryId,
            dispatchId: ctx.dispatchId,
            worktreeHandle,
            workerAddress: session.value.address,
          });
          upsertTrackedDispatch(handle, {
            dispatchId: ctx.dispatchId,
            factoryId: ctx.factoryId,
            worktreeHandle,
            workerAddress: session.value.address,
            now: now(),
          });
          const snapshot: WorkerSnapshot = {
            address: session.value.address,
            ...(session.value.name.length > 0 ? { name: session.value.name } : {}),
            state: session.value.state,
            labels: session.value.labels,
          };
          bus.emit({ type: "foreman.worker", factoryId: ctx.factoryId, worker: snapshot });
          workerResult = session.value;
        }
        if (workerResult === null) {
          await cleanup();
          return fail("IO_FAILED");
        }
        // A worker owns the worktree from here; reclaim removes it, not this failure path.
        created = null;
        return { ok: true, workerAddress: workerResult.address };
      } catch {
        await cleanup();
        return fail("IO_FAILED");
      }
    };
    let result: IntentOutboxResult;
    try {
      result = await runIntentOutbox({ db: handle, dispatch, now }, { context: localContext, text });
    } catch {
      return { ok: false, code: "IO_FAILED" };
    }
    if (!result.ok) {
      const code = dispatchFailure ?? result.code;
      if (dispatchFailure !== null || !result.code.startsWith("INTENT_")) {
        onAlarm(code, factoryIdValue);
      }
      return {
        ok: false,
        code: result.code,
        ...(result.intentId !== undefined ? { intentId: result.intentId } : {}),
        ...(dispatchFailureMessage !== undefined ? { message: dispatchFailureMessage } : {}),
      };
    }
    if (result.intent.action !== "dispatch") {
      return {
        ok: true,
        intentId: result.intentId,
        dispatched: false,
        action: result.intent.action,
      };
    }
    return {
      ok: true,
      intentId: result.intentId,
      dispatched: true,
      workerAddress: result.receipt.workerAddress ?? "",
    };
  };

  /** A settled Foreman reply enters the intent loop; refusals become closed-code alarms only. */
  const handleTurnReply = async (factoryIdValue: FactoryId, reply: string): Promise<void> => {
    try {
      const parsed = parseMstarIntent(reply);
      if (!parsed.ok) {
        // A plain conversational reply carries no intent; malformed blocks are protocol refusals.
        if (parsed.code !== "INTENT_MISSING") onAlarm(parsed.code, factoryIdValue);
        return;
      }
      const handle = db;
      if (handle === null) return;
      const ids = nextIntentContext(factoryIdValue);
      const admitted = admitIntent(parsed.intent, ids);
      if (!admitted.ok) {
        onAlarm(admitted.code, factoryIdValue);
        return;
      }
      if (parsed.intent.action !== "dispatch") {
        const intentId = intentIdFor(ids, parsed.intent.action);
        recordIntent(handle, { context: ids, intent: parsed.intent, intentId, now: now() });
        applyIntentReceipt(handle, intentId, { ok: true, now: now() });
        return;
      }
      let context = options.intentContext?.(factoryIdValue, ids) ?? null;
      if (context === null || !isWorkerProfile(context.workerProfile)) {
        const fallback = await resolveTemplateDispatchFallback();
        if (fallback === null) {
          onAlarm("WORKER_PROFILE_UNSUPPORTED", factoryIdValue);
          return;
        }
        context = {
          ...(context ?? ids),
          workerProfile: fallback.workerProfile,
          ...(fallback.templateName !== undefined ? { templateName: fallback.templateName } : {}),
        };
      }
      await dispatchIntent(factoryIdValue, context, reply);
    } catch (cause) {
      report("foreman turn intent failed", cause);
      onAlarm("IO_FAILED", factoryIdValue);
    }
  };

  const modelPreferenceKey = (model: ExternalBrainModelPreference | null | undefined): string => {
    if (model == null) return "";
    return `${model.provider ?? ""}\u0000${model.modelId}\u0000${model.reasoningEffort ?? ""}`;
  };

  const resolveDesiredChiefModel = (): ExternalBrainModelPreference | null => {
    if (desiredChiefModel !== undefined) return desiredChiefModel;
    const resolved = options.resolveChiefModel?.();
    if (resolved !== undefined) return resolved;
    if (options.chiefModel !== undefined) return options.chiefModel;
    return options.sessionRequest?.("hub" as FactoryId)?.model ?? null;
  };

  const ensureChiefSession = (): Promise<ExternalBrainSession | null> => {
    const requestedModel = resolveDesiredChiefModel();
    const requestedKey = modelPreferenceKey(requestedModel);
    if (chiefSession !== null) {
      if (activeChiefModelKey === null || activeChiefModelKey === requestedKey || chiefTurn !== null) {
        return Promise.resolve(chiefSession);
      }
    }
    if (chiefSessionOpening !== null) return chiefSessionOpening;
    const brainPort = port;
    if (brainPort === null) return Promise.resolve(null);
    const cwd = options.chiefCwd ?? appDataPaths(process.dataDir)?.hubState ?? null;
    const existing = chiefSession;
    const opening = (async (): Promise<ExternalBrainSession | null> => {
      if (existing !== null) {
        if (requestedModel !== null && typeof existing.setModel === "function") {
          const switched = await existing.setModel(requestedModel).catch(() => null);
          if (switched !== null && switched.ok) {
            activeChiefModelKey = requestedKey;
            return existing;
          }
        }
        if (chiefSession === existing) {
          chiefSession = null;
          activeChiefModelKey = null;
        }
        try {
          await existing.close();
        } catch (cause) {
          report("chief session close failed", cause);
        }
      }
      const opened = await brainPort.openSession({
        target,
        ...(cwd !== null ? { cwd } : {}),
        ...(requestedModel !== null ? { model: requestedModel } : {}),
      });
      if (!opened.ok) {
        report("hub chief session open failed", opened.code);
        return null;
      }
      if (disposed) {
        try {
          await opened.value.close();
        } catch (cause) {
          report("chief session close failed", cause);
        }
        return null;
      }
      chiefSession = opened.value;
      activeChiefModelKey = requestedKey;
      return opened.value;
    })();
    chiefSessionOpening = opening;
    const clearOpening = (): void => {
      if (chiefSessionOpening === opening) chiefSessionOpening = null;
    };
    void opening.then(clearOpening, clearOpening);
    return opening;
  };

  const setChiefModel = async (model: ExternalBrainModelPreference | null): Promise<boolean> => {
    desiredChiefModel = model;
    const nextKey = modelPreferenceKey(model);
    const current = chiefSession;
    if (current === null) {
      activeChiefModelKey = null;
      return true;
    }
    if (activeChiefModelKey === nextKey) return true;
    if (chiefInFlight || chiefTurn !== null) {
      // Defer switching until the active chief turn settles.
      return true;
    }
    if (model !== null && typeof current.setModel === "function") {
      try {
        const switched = await current.setModel(model);
        if (switched.ok) {
          activeChiefModelKey = nextKey;
          return true;
        }
      } catch (cause) {
        report("chief session setModel failed", cause);
      }
    }
    if (chiefSession === current) {
      chiefSession = null;
      activeChiefModelKey = null;
    }
    try {
      await current.close();
    } catch (cause) {
      report("chief session close failed", cause);
    }
    return true;
  };

  const pendingDecisionCounts = (): { readonly outboxL2: number; readonly mstarView: number } => {
    const outboxIds = new Set<string>();
    let outboxL2 = 0;
    const handle = db;
    if (handle !== null) {
      try {
        for (const card of listUnacknowledgedOutboxCards(handle, 200)) {
          outboxIds.add(card.cardId);
          outboxL2 += 1;
        }
      } catch {
        // Degrade gracefully if the store is unavailable.
      }
    }
    let mstarView = 0;
    const pendingViewKeys = new Set<string>();
    try {
      for (const { bridge, factoryId: bridgeFactoryId } of activeViewBridges()) {
        try {
          for (const item of readMstarPendingDecisions(bridge.lastSnapshot())) {
            const viewKey = `${bridgeFactoryId ?? ""}::${item.id}`;
            if (pendingViewKeys.has(viewKey)) continue;
            pendingViewKeys.add(viewKey);
            if (outboxIds.has(item.id)) continue;
            mstarView += 1;
          }
        } catch {
          // Keep counting decisions from remaining bridges.
        }
      }
    } catch {
      // Degrade gracefully if bridges are unavailable.
    }
    return { outboxL2, mstarView };
  };

  const runChiefTurn = async (
    session: ExternalBrainSession,
    prompt: string,
    turnId: string,
    userText: string,
    controller: AbortController,
  ): Promise<void> => {
    let outcome: "completed" | "failed" | "cancelled" = "completed";
    try {
      const collect = async (
        input: string,
      ): Promise<{ readonly result: ExternalBrainResult<void>; readonly text: string }> => {
        let text = "";
        try {
          recordResumeToken(CHIEF_TURN_EVENT_FACTORY_ID, session.resumeToken?.());
        } catch {
          // Telemetry is observability-only; never abort the turn.
        }
        const result = await session.turn(
          input,
          (frame) => {
            if (frame.kind === "text") text += frame.text;
            try {
              recordActorFrame(CHIEF_TURN_EVENT_FACTORY_ID, frame);
            } catch {
              // Telemetry is observability-only; never abort the turn.
            }
          },
          controller.signal,
        );
        if (!result.ok) recordRefusal(result);
        return { result, text };
      };
      const failTurn = (detail: string): void => {
        outcome = "failed";
        if (disposed) return;
        const handle = db;
        if (handle === null) return;
        appendChiefMessage(handle, {
          role: "turn-failed",
          text: "",
          occurredAt: new Date(now()).toISOString(),
        });
        report(`hub chief turn ${turnId} failed`, detail);
      };
      const stopTurn = (): void => {
        outcome = "cancelled";
        if (disposed) return;
        const handle = db;
        if (handle === null) return;
        appendChiefMessage(handle, {
          role: "foreman",
          text: CHIEF_CANCELLED_COPY,
          occurredAt: new Date(now()).toISOString(),
        });
      };
      let turn = await collect(prompt);
      if (disposed) return;
      if (controller.signal.aborted || (!turn.result.ok && turn.result.code === "CANCELLED")) {
        stopTurn();
        return;
      }
      if (!turn.result.ok) {
        failTurn(turn.result.message);
        return;
      }
      let reply = turn.text;
      let parsed = parseMstarIntent(reply);
      let repaired = false;
      if (!parsed.ok && parsed.code !== "INTENT_MISSING" && planIntentRepair(parsed, 0).needed) {
        repaired = true;
        turn = await collect(buildRepairPrompt(parsed));
        if (disposed) return;
        if (controller.signal.aborted || (!turn.result.ok && turn.result.code === "CANCELLED")) {
          stopTurn();
          return;
        }
        if (!turn.result.ok) {
          failTurn(turn.result.message);
          return;
        }
        reply = turn.text;
        parsed = parseMstarIntent(reply);
      }
      if (disposed) return;
      const handle = db;
      if (handle === null) return;
      const visibleText = stripIntentBlocks(reply);
      const replyText = visibleText.length > 0 ? visibleText : CHIEF_INTENT_ONLY_FALLBACK;
      const appendForeman = (text: string): void => {
        appendChiefMessage(handle, {
          role: "foreman",
          text,
          occurredAt: new Date(now()).toISOString(),
        });
      };
      const deferredDispatch = parsed.ok && parsed.intent.action === "dispatch";
      if (!deferredDispatch) appendForeman(replyText);
      await captureChiefReply(userText, visibleText, turnId);
      if (!parsed.ok) {
        if (parsed.code !== "INTENT_MISSING" || repaired) onAlarm(parsed.code);
        return;
      }
      if (parsed.intent.action !== "dispatch") return;
      const intent = parsed.intent;
      let resolvedFactory: FactoryId | null = null;
      try {
        resolvedFactory =
          options.resolveChiefDispatchTarget?.(intent) ??
          resolveDefaultChiefDispatchTarget(
            intent,
            store.listFactories(),
            chiefSelectedFactoryId,
            userText,
          );
        if (resolvedFactory === null) {
          appendForeman(replyText);
          onAlarm("CHIEF_DISPATCH_UNRESOLVED");
          return;
        }
        const ids = nextIntentContext(resolvedFactory);
        let context = options.intentContext?.(resolvedFactory, ids) ?? null;
        if (context === null || !isWorkerProfile(context.workerProfile)) {
          const fallback = await resolveTemplateDispatchFallback();
          if (fallback === null) {
            appendForeman(UNSUPPORTED_WORKER_PROFILE_MESSAGE);
            onAlarm("WORKER_PROFILE_UNSUPPORTED", resolvedFactory);
            return;
          }
          context = {
            ...(context ?? ids),
            workerProfile: fallback.workerProfile,
            ...(fallback.templateName !== undefined ? { templateName: fallback.templateName } : {}),
          };
        }
        // The chief's cell_id names the factory; the worktree cell stays a single segment.
        const dispatchReply = [
          "```mstar-intent",
          JSON.stringify({
            v: intent.v,
            action: intent.action,
            cell_id: context.cellId,
            task: intent.task,
          }),
          "```",
        ].join("\n");
        const dispatched = await dispatchIntent(resolvedFactory, context, dispatchReply);
        appendForeman(
          dispatched.ok
            ? replyText
            : (dispatched.message ?? "派活失败，任务未送达。"),
        );
      } catch (cause) {
        appendForeman(replyText);
        report("hub chief dispatch failed", cause);
        onAlarm("IO_FAILED", resolvedFactory ?? undefined);
      }
    } catch (cause) {
      outcome = "failed";
      if (!disposed) {
        const handle = db;
        if (handle !== null) {
          try {
            appendChiefMessage(handle, {
              role: "turn-failed",
              text: "",
              occurredAt: new Date(now()).toISOString(),
            });
          } catch {
            // The failure report below is the durable signal.
          }
        }
        report(`hub chief turn ${turnId} failed`, cause);
      }
    } finally {
      chiefInFlight = false;
      if (chiefAbort === controller) chiefAbort = null;
      if (!disposed) emitChiefTurn(outcome);
    }
  };

  const admitChiefTurn = async (
    text: string,
    mode: "user" | "event",
  ): Promise<TurnAdmission> => {
    const trimmed = text.trim();
    if (trimmed.length === 0) return { status: "refused", reason: "unmeasurable" };
    if (disposed || drained) return { status: "refused", reason: "hub-stopping" };
    await ready;
    if (disposed || drained) return { status: "refused", reason: "hub-stopping" };
    const handle = db;
    if (handle === null || port === null) return { status: "refused", reason: "unavailable" };
    if (chiefInFlight) return { status: "busy" };
    chiefInFlight = true;
    let session: ExternalBrainSession | null = null;
    try {
      session = await ensureChiefSession();
    } catch (cause) {
      chiefInFlight = false;
      report("hub chief session open failed", cause);
      return { status: "refused", reason: "unavailable" };
    }
    if (disposed || drained) {
      chiefInFlight = false;
      return { status: "refused", reason: "hub-stopping" };
    }
    if (session === null) {
      chiefInFlight = false;
      return { status: "refused", reason: "unavailable" };
    }
    try {
      chiefTurnCounter += 1;
      const turnId = `hub_chief:${now()}:${chiefTurnCounter}`;
      const history = listChiefMessages(handle).slice(-CHIEF_HISTORY_LIMIT);
      const recallContext = await recallChiefContext(trimmed);
      if (disposed || drained) {
        chiefInFlight = false;
        return { status: "refused", reason: "hub-stopping" };
      }
      const message = appendChiefMessage(handle, {
        role: mode === "event" ? "foreman" : "human",
        text: mode === "event" ? `[event] ${trimmed}` : trimmed,
        occurredAt: new Date(now()).toISOString(),
      });
      let sceneSnapshot: FactorySceneIR | null = null;
      try {
        sceneSnapshot = await getSceneSnapshot();
      } catch {
        sceneSnapshot = null;
      }
      const rosterActors: readonly SceneActorIR[] = sceneSnapshot?.actors ?? [];
      let liveAlarms: readonly ForemanAlarm[] = [];
      try {
        liveAlarms = listForemanAlarms(handle);
      } catch {
        liveAlarms = [];
      }
      const pendingDecisions: SceneDecisionIR[] = [...(sceneSnapshot?.decisions ?? [])];
      for (const { bridge, factoryId: bridgeFactoryId } of activeViewBridges()) {
        const viewPending = readMstarPendingDecisions(bridge.lastSnapshot());
        for (const item of viewPending) {
          if (pendingDecisions.some((decision) => decision.id === item.id)) continue;
          pendingDecisions.push({
            id: item.id,
            ...(bridgeFactoryId !== undefined ? { factoryId: bridgeFactoryId } : {}),
            title: item.title,
            summary: item.prompt,
            options: item.options,
            createdMs: 0,
            source: "mstar_view",
            ...(item.bundleId !== undefined ? { bundleId: item.bundleId } : {}),
            ...(item.key !== undefined ? { key: item.key } : {}),
            ...(item.revision !== undefined ? { revision: item.revision } : {}),
          });
        }
      }
      const liveFacts: ChiefLiveFacts = {
        alarms: liveAlarms,
        decisions: pendingDecisions,
        factories: sceneSnapshot?.factories ?? [],
        machines: sceneSnapshot?.machines ?? [],
        recentExchanges: sceneSnapshot?.recentExchanges ?? [],
      };
      const prompt = buildChiefPrompt(
        history,
        trimmed,
        recallContext,
        store.listFactories(),
        mode === "event" ? "事件" : "用户",
        rosterActors,
        liveFacts,
        resolveAssistantName(),
      );
      const controller = new AbortController();
      chiefAbort = controller;
      const turnPromise = runChiefTurn(session, prompt, turnId, trimmed, controller)
        .catch((cause) => {
          report(`hub chief turn ${turnId} failed`, cause);
        })
        .finally(() => {
          if (chiefTurn === turnPromise) chiefTurn = null;
        });
      chiefTurn = turnPromise;
      return { status: "admitted", turnId, humanSequence: message.sequence };
    } catch (cause) {
      chiefInFlight = false;
      report("hub chief admission failed", cause);
      return { status: "refused", reason: "unavailable" };
    }
  };

  const verifyWorkerHead = async (
    worktreeHandle: string,
    _dispatchId: string,
  ): Promise<WorkerHeadVerification> => {
    await ready;
    const head = await factoryExec.worktreeHead(worktreeHandle);
    if (!head.ok) return { ok: false, code: head.code };
    // mstar-harness orchestrator commits are expected; commit gating lives in the harness.
    return { ok: true };
  };

  const getSceneSnapshot = async (): Promise<FactorySceneIR> => {
    await ready;
    const generatedAtMs = now();
    const handle = db;
    const machines: SceneMachineIR[] = [];
    const actors: SceneActorIR[] = [];
    let terminals: readonly HcTerminal[] = [];
    const listAll = factoryExec.listAllHcTerminals;
    if (typeof listAll === "function") {
      try {
        const listed = await listAll.call(factoryExec);
        if (listed.ok) {
          for (const machine of listed.value.machines) {
            machines.push({
              id: machine.name,
              ownerLabel: machine.name,
              rawName: machine.name,
              kind: sceneMachineKind(machine.name),
              status: sceneMachineStatus(machine.state),
            });
          }
          terminals = listed.value.terminals;
        } else {
          report("scene snapshot terminal listing refused", listed.code);
        }
      } catch (cause) {
        report("scene snapshot terminal listing failed", cause);
      }
    }
    if (terminals.length > 0) {
      const detailFn = factoryExec.getHcTerminalDetail;
      const details = await Promise.all(
        terminals.map(async (terminal): Promise<HcTerminalDetail | null> => {
          if (typeof detailFn !== "function") return null;
          try {
            const detail = await detailFn.call(factoryExec, terminal.address);
            return detail.ok ? detail.value : null;
          } catch (cause) {
            report(`scene snapshot terminal detail failed for ${terminal.address}`, cause);
            return null;
          }
        }),
      );
      const liveAddresses = terminals
        .filter((terminal) => {
          const state = terminal.state ?? "";
          return state !== "finished" && state !== "exited" && state !== "closed";
        })
        .map((terminal) => terminal.address);
      terminals.forEach((terminal, index) => {
        const takingOver = takingOverKeys.has(terminal.address);
        const detail = details[index] ?? null;
        const labels = detail?.labels ?? {};
        const cwd = nonEmptyText(terminal.cwd);
        const repoKey =
          nonEmptyText(labels.repo_display_name) ??
          (cwd !== undefined ? cwd.split(/[\\/]+/).filter((segment) => segment.length > 0).pop() : undefined);
        let identity: ActorIdentity | null = null;
        if (handle !== null) {
          try {
            identity =
              findActorIdentityForActor(handle, terminal.address) ??
              (isShellAgent(terminal.agent)
                ? null
                : findActorIdentityByBinding(handle, {
                    repoKey,
                    cwd,
                    role: sceneActorRoleOrExternal(labels.session_role),
                    currentAddress: terminal.address,
                    liveAddresses,
                  }));
          } catch (cause) {
            report(`scene snapshot identity read failed for ${terminal.address}`, cause);
          }
        }
        actors.push(withActorTelemetry(sceneActorFromTerminal(terminal, detail, takingOver, identity)));
      });
    }
    const decisions: SceneDecisionIR[] = [];
    const unacknowledgedOutboxByFactory = new Map<string, number>();
    if (handle !== null) {
      try {
        const inboxEvents = listInboxEvents(handle, { limit: 200 });
        for (const card of listUnacknowledgedOutboxCards(handle, 200)) {
          if (card.factoryId !== null) {
            unacknowledgedOutboxByFactory.set(
              card.factoryId,
              (unacknowledgedOutboxByFactory.get(card.factoryId) ?? 0) + 1,
            );
          }
          const inbox = inboxEvents.find((event) =>
            inboxPayloadMatchesCard(
              parseEventPayload(event.payloadJson),
              card.cardId,
              event.eventId,
              event.dedupeKey,
            ),
          );
          const payload = inbox === undefined ? null : parseEventPayload(inbox.payloadJson);
          const targetAlias = targetAliasFromPayload(payload);
          const deliverableRef = nonEmptyText(card.deliverableRef);
          const payloadPrRef =
            payload !== null && typeof payload.prRef === "string" ? nonEmptyText(payload.prRef) : undefined;
          const prRef =
            deliverableRef !== undefined && /#\d+|^https?:\/\//i.test(deliverableRef)
              ? deliverableRef
              : payloadPrRef;
          const cardBundleId = nonEmptyText(card.bundleId ?? undefined);
          const payloadBundleId =
            payload !== null && typeof payload.bundleId === "string"
              ? nonEmptyText(payload.bundleId)
              : undefined;
          const bundleId = cardBundleId ?? payloadBundleId;
          const key = readPayloadString(payload, ["decisionKey", "decision_key", "key"]) ?? card.cardId;
          const revision = readPayloadRevision(payload) ?? "1";
          const targetActorId = readPayloadString(payload, [
            "targetActorId",
            "target_actor_id",
            "actorId",
            "actor_id",
          ]);
          const createdMs = Date.parse(card.createdAt);
          decisions.push({
            id: card.cardId,
            ...(card.factoryId !== null ? { factoryId: card.factoryId } : {}),
            ...(targetActorId !== undefined ? { actorId: targetActorId } : {}),
            title: card.conclusion,
            summary: card.body,
            options: (card.options ?? []).map((option) => ({ id: option.id, label: option.label })),
            createdMs: Number.isNaN(createdMs) ? 0 : createdMs,
            ...(bundleId !== undefined ? { bundleId } : {}),
            ...(prRef !== undefined ? { prRef } : {}),
            ...(key !== undefined ? { key } : {}),
            ...(revision !== undefined ? { revision } : {}),
            source: "outbox",
            ...(targetAlias !== undefined ? { targetAlias } : {}),
          });
        }
      } catch (cause) {
        report("scene snapshot outbox read failed", cause);
      }
    }
    const pendingViewKeys = new Set<string>();
    for (const { bridge, factoryId: bridgeFactoryId } of activeViewBridges()) {
      for (const item of readMstarPendingDecisions(bridge.lastSnapshot())) {
        const viewKey = `${bridgeFactoryId ?? ""}::${item.id}`;
        if (pendingViewKeys.has(viewKey)) continue;
        pendingViewKeys.add(viewKey);
        if (decisions.some((decision) => decision.id === item.id)) continue;
        const factoryIdValue = bridgeFactoryId;
        decisions.push({
          id: item.id,
          ...(factoryIdValue !== undefined ? { factoryId: factoryIdValue } : {}),
          title: item.title,
          summary: item.prompt,
          options: item.options,
          createdMs: 0,
          source: "mstar_view",
          ...(item.bundleId !== undefined ? { bundleId: item.bundleId } : {}),
          ...(item.key !== undefined ? { key: item.key } : {}),
          ...(item.revision !== undefined ? { revision: item.revision } : {}),
        });
      }
    }
    const factoriesList = store.listFactories();
    let repoMounts: readonly PersistedRepoMount[] = [];
    if (handle !== null) {
      try {
        repoMounts = listRepoMounts(handle);
      } catch (cause) {
        report("scene snapshot repo mount read failed", cause);
      }
    }
    const persistedMountByHandle = new Map(
      repoMounts.map((mount) => [mount.repoHandle, mount] as const),
    );
    const reposForFactory = (factoryIdValue: string): readonly SceneRepoRefIR[] => {
      const handles = new Set<string>();
      for (const mount of repoMounts) {
        if (mount.factoryId === factoryIdValue) handles.add(mount.repoHandle);
      }
      for (const [candidate, bound] of repoFactories) {
        if (bound === factoryIdValue) handles.add(candidate);
      }
      return [...handles].sort().map((repoHandleValue) => {
        const mountedRepo = mountedRepos.get(repoHandleValue);
        const mount = persistedMountByHandle.get(repoHandleValue);
        return {
          repoHandle: repoHandleValue,
          displayName: mountedRepo?.displayName ?? repoHandleValue,
          defaultBranch: mountedRepo?.defaultBranch ?? "unknown",
          ...(mount !== undefined ? { path: mount.path } : {}),
        };
      });
    };
    const factories: SceneFactoryIR[] = factoriesList.map((factory) => {
      const factoryActors = actors.filter((actor) => actor.factoryId === factory.id);
      let repoHandle = repoMounts.find((mount) => mount.factoryId === factory.id)?.repoHandle;
      if (repoHandle === undefined) {
        for (const [candidate, bound] of repoFactories) {
          if (bound === factory.id) {
            repoHandle = candidate;
            break;
          }
        }
      }
      const mounted = repoHandle !== undefined ? mountedRepos.get(repoHandle) : undefined;
      const repos = reposForFactory(factory.id);
      const harnessSummary: SceneHarnessSummaryIR = harnessSummaryByFactory.get(factory.id) ?? {
        activeWorkflows: 0,
        pendingBundleCount: 0,
        pendingDecisionCount: unacknowledgedOutboxByFactory.get(factory.id) ?? 0,
        updatedAtMs: generatedAtMs,
        source: "fallback",
      };
      return {
        id: factory.id,
        name: factory.name,
        ...(repoHandle !== undefined ? { repoHandle } : {}),
        ...(mounted !== undefined
          ? { repoDisplayName: mounted.displayName, defaultBranch: mounted.defaultBranch }
          : {}),
        activeActorCount: factoryActors.filter(
          (actor) => actor.state === "working" || actor.state === "taking_over",
        ).length,
        pendingDecisionCount: decisions.filter((decision) => decision.factoryId === factory.id).length,
        takingOverCount: factoryActors.filter((actor) => actor.takingOver).length,
        ...(repos.length > 0 ? { repos } : {}),
        harnessSummary,
      };
    });
    const memories: SceneMemoryIR[] = [];
    const mcpStatus = await resolveMcpBinaryStatus();
    const addMemory = async (
      mind: MindcoreHandlePort | null,
      scope: "hub" | "factory",
      factoryIdValue?: string,
    ): Promise<void> => {
      if (mind === null) return;
      try {
        const listed = await mind.listProfileRecords();
        if (!listed.ok) report("scene snapshot mind read failed", listed.code);
        const records = listed.ok ? listed.value : [];
        const remembered = records.filter((record) => record.status !== "pending");
        const native = await readNativeCandidates(mind, undefined, SCENE_CANDIDATE_MAX_PAGES);
        if (native !== null) {
          if (!native.ok) report("scene snapshot mind read failed", native.code);
          else if (native.value.truncated) {
            report("scene snapshot mind read truncated", SCENE_CANDIDATE_MAX_PAGES);
          }
          const nativeCandidates = native.ok
            ? native.value.candidates.map((candidate) =>
                mapNativeCandidate(candidate, scope, factoryIdValue, mind.principalId),
              )
            : [];
          const pendingCandidates = nativeCandidates.filter(
            (candidate) => candidate.status === "pending",
          );
          const candidates = [
            ...pendingCandidates,
            ...nativeCandidates.filter((candidate) => candidate.status !== "pending"),
          ].slice(0, 20);
          memories.push({
            scope,
            ...(factoryIdValue !== undefined ? { factoryId: factoryIdValue } : {}),
            label: mind.mindId,
            rev: 0,
            rememberedCount: remembered.length,
            pendingCount: pendingCandidates.length,
            notes: remembered
              .slice(0, 5)
              .map((record) => (record.summary ?? record.content).slice(0, 200)),
            candidates,
            liveConnected: true,
            mcpBinaryAvailable: mcpStatus.available,
            mcpCommandHint: mcpStatus.commandHint,
          });
          return;
        }
        const pending = records.filter((record) => record.status === "pending");
        const candidateMap = new Map<string, SceneMemoryCandidateIR>();
        for (const record of pending.slice(0, 20)) {
          candidateMap.set(record.recordId, {
            id: record.recordId,
            scope,
            ...(factoryIdValue !== undefined ? { factoryId: factoryIdValue } : {}),
            summary: (record.summary ?? record.content).slice(0, 200),
            kind: record.kind ?? "memory",
            principal: mind.principalId,
            source: "mindcore",
            status: "pending",
          });
        }
        const localRows = handle === null ? [] : listHubMindCandidates(handle, mind.mindId);
        for (const row of localRows) {
          const status =
            row.status === "promoted" || row.status === "dropped" ? row.status : "pending";
          candidateMap.set(row.candidate_id, {
            id: row.candidate_id,
            scope,
            ...(factoryIdValue !== undefined ? { factoryId: factoryIdValue } : {}),
            summary: row.summary.slice(0, 200),
            kind: row.kind,
            principal: row.principal,
            source: "mindcore",
            status,
          });
        }
        const allCandidates = [...candidateMap.values()];
        const pendingCandidates = allCandidates.filter(
          (candidate) => candidate.status === "pending",
        );
        const candidates = [
          ...pendingCandidates,
          ...allCandidates.filter((candidate) => candidate.status !== "pending"),
        ].slice(0, 20);
        memories.push({
          scope,
          ...(factoryIdValue !== undefined ? { factoryId: factoryIdValue } : {}),
          label: mind.mindId,
          rev: 0,
          rememberedCount: remembered.length,
          pendingCount: pendingCandidates.length,
          notes: remembered
            .slice(0, 5)
            .map((record) => (record.summary ?? record.content).slice(0, 200)),
          candidates,
          liveConnected: true,
          mcpBinaryAvailable: mcpStatus.available,
          mcpCommandHint: mcpStatus.commandHint,
        });
      } catch (cause) {
        report("scene snapshot mind read failed", cause);
      }
    };
    await addMemory(hubMindHandle, "hub");
    for (const factory of factoriesList) {
      await addMemory(resolveFactoryMind(factory.id), "factory", factory.id);
    }
    let exchangeRows: readonly SceneExchangeRecordIR[] = [];
    if (handle !== null) {
      try {
        exchangeRows = listActorExchangeRows(handle, { limit: 200 });
      } catch (cause) {
        report("scene snapshot exchange read failed", cause);
      }
    }
    const collapsedShellCount = actors.filter(
      (actor) => actor.isShellNoise === true && actor.kind === "external_hc",
    ).length;
    return buildFactorySceneIR({
      generatedAtMs,
      machines,
      factories,
      actors,
      decisions,
      memories,
      filteredNoiseCount: noiseFilteredCount,
      exchanges: aggregateExchangePairs(exchangeRows),
      recentExchanges: exchangeRows.slice(0, 50),
      collapsedShellCount,
      hcLabelSyncEnabled,
    });
  };

  const upsertActorIdentity = async (
    input: UpsertActorIdentityRequest,
  ): Promise<FactoryExecResult<ActorIdentityView>> => {
    await ready;
    const handle = db;
    if (handle === null) return { ok: false, code: "IO_FAILED" };
    const address = nonEmptyText(input.address);
    const actorId = input.actorId ?? address;
    if (actorId === undefined) {
      return { ok: false, code: "INVALID_INPUT" };
    }
    let labels: Readonly<Record<string, string>> = {};
    let title: string | undefined;
    let foregroundCwd: string | undefined;
    let terminal: HcTerminal | undefined;
    let liveAddresses: readonly string[] = [];
    if (address !== undefined) {
      const detailFn = factoryExec.getHcTerminalDetail;
      if (typeof detailFn === "function") {
        try {
          const detail = await detailFn.call(factoryExec, address);
          if (detail.ok) {
            labels = detail.value.labels;
            title = nonEmptyText(detail.value.title);
            foregroundCwd = nonEmptyText(detail.value.foreground?.cwd);
          }
        } catch (cause) {
          report(`actor identity detail lookup failed for ${address}`, cause);
        }
      }
      const listAll = factoryExec.listAllHcTerminals;
      if (typeof listAll === "function") {
        try {
          const listed = await listAll.call(factoryExec);
          if (listed.ok) {
            terminal = listed.value.terminals.find((item) => item.address === address);
            liveAddresses = listed.value.terminals
              .filter((item) => {
                const state = item.state ?? "";
                return state !== "finished" && state !== "exited" && state !== "closed";
              })
              .map((item) => item.address);
          }
        } catch (cause) {
          report(`actor identity terminal lookup failed for ${address}`, cause);
        }
      }
    }
    const sessionRole = labels.session_role;
    const managed =
      nonEmptyText(labels.factory_id) !== undefined ||
      (sessionRole !== undefined && MANAGED_SCENE_ROLES[sessionRole] === true);
    const cwd = input.cwd ?? nonEmptyText(terminal?.cwd) ?? foregroundCwd;
    const displayName = input.displayName ?? title ?? nonEmptyText(terminal?.name);
    const duty = input.duty ?? nonEmptyText(labels["mstar.duty"]);
    const repoKey = input.repoKey ?? nonEmptyText(labels.repo_display_name);
    const role = input.role ?? sceneActorRoleOrExternal(sessionRole);
    const shellNoise = terminal !== undefined && isShellAgent(terminal.agent);
    const existing =
      findActorIdentityForActor(handle, actorId) ??
      (address !== undefined && address !== actorId ? findActorIdentityForActor(handle, address) : null) ??
      (shellNoise
        ? null
        : findActorIdentityByBinding(handle, {
            repoKey,
            cwd,
            role,
            currentAddress: address ?? actorId,
            liveAddresses,
          }));
    const adoptionMode: SceneActorAdoptionMode =
      input.adoptionMode ?? existing?.adoptionMode ?? (managed ? "managed" : "readonly_external");
    let alias: string | undefined;
    if (input.alias !== undefined) {
      alias = normalizeAlias(input.alias);
      if (alias.length === 0) return { ok: false, code: "INVALID_INPUT" };
    } else {
      alias = deriveActorAlias({
        storedAlias: existing?.alias,
        hcLabelAlias: labels["mstar.alias"],
        hcName: title ?? terminal?.name ?? input.displayName,
        where: terminal?.where ?? undefined,
        cwd: terminal?.cwd ?? input.cwd,
        address: address ?? input.actorId,
      });
      const aliasOwner = findActorIdentityByAlias(handle, alias);
      if (aliasOwner !== null && aliasOwner.actorId !== existing?.actorId) {
        alias = allocateUniqueActorAlias(handle, deriveActorAlias({ address: address ?? input.actorId }), existing?.actorId);
      }
    }
    const upserted = upsertActorIdentityRow(handle, {
      actorId,
      ...(address !== undefined ? { address } : {}),
      alias,
      ...(displayName !== undefined ? { displayName } : {}),
      ...(duty !== undefined ? { duty } : {}),
      adoptionMode,
      ...(input.machineId !== undefined ? { machineId: input.machineId } : {}),
      ...(repoKey !== undefined ? { repoKey } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      role,
      ...(input.factoryId !== undefined ? { factoryId: input.factoryId } : {}),
      hcLabelSynced: false,
      liveAddresses,
      shellNoise,
      now: now(),
    });
    if (!upserted.ok) {
      return {
        ok: false,
        code: upserted.code === "ALIAS_TAKEN" ? "LABEL_MISMATCH" : "INVALID_INPUT",
      };
    }
    let hcLabelSynced = false;
    const setLabels = factoryExec.setHcTerminalLabels;
    const takingOver =
      takingOverKeys.has(actorId) || (address !== undefined && takingOverKeys.has(address));
    if (
      hcLabelSyncEnabled &&
      adoptionMode !== "readonly_external" &&
      address !== undefined &&
      typeof setLabels === "function" &&
      !takingOver
    ) {
      const duty = upserted.identity.duty;
      const update: HcTerminalLabelUpdate = {
        "mstar.alias": upserted.identity.alias,
        ...(duty !== undefined && duty.length > 0 ? { "mstar.duty": duty } : {}),
      };
      try {
        const synced = await setLabels.call(factoryExec, { address, labels: update });
        hcLabelSynced = synced.ok;
      } catch (cause) {
        report(`hc label sync failed for ${address}`, cause);
      }
      setActorIdentityHcLabelSynced(handle, upserted.identity.actorId, hcLabelSynced);
    }
    return { ok: true, value: { ...upserted.identity, hcLabelSynced } };
  };

  const adoptExternalActor = async (
    input: AdoptExternalActorRequest,
  ): Promise<FactoryExecResult<ActorIdentityView>> => {
    await ready;
    const handle = db;
    if (handle === null) return { ok: false, code: "IO_FAILED" };
    const address = nonEmptyText(input.address);
    if (address === undefined) return { ok: false, code: "INVALID_INPUT" };
    const detailFn = factoryExec.getHcTerminalDetail;
    if (typeof detailFn !== "function") return { ok: false, code: "HC_UNAVAILABLE" };
    let detail: FactoryExecResult<HcTerminalDetail>;
    try {
      detail = await detailFn.call(factoryExec, address);
    } catch (cause) {
      report(`adopt external detail lookup failed for ${address}`, cause);
      return { ok: false, code: "HC_UNAVAILABLE" };
    }
    if (!detail.ok) return { ok: false, code: detail.code };
    const labels = detail.value.labels;
    const sessionRole = labels.session_role;
    const managed =
      nonEmptyText(labels.factory_id) !== undefined ||
      (sessionRole !== undefined && MANAGED_SCENE_ROLES[sessionRole] === true);
    if (managed) return { ok: false, code: "INVALID_INPUT" };
    const existing = findActorIdentityForActor(handle, address);
    const alias =
      input.alias ??
      deriveActorAlias({
        storedAlias: existing?.alias,
        hcLabelAlias: labels["mstar.alias"],
        hcName: detail.value.title ?? undefined,
        address,
      });
    const duty = input.duty ?? nonEmptyText(labels["mstar.duty"]);
    let terminal: HcTerminal | undefined;
    const listAll = factoryExec.listAllHcTerminals;
    if (typeof listAll === "function") {
      try {
        const listed = await listAll.call(factoryExec);
        if (listed.ok) terminal = listed.value.terminals.find((item) => item.address === address);
      } catch (cause) {
        report(`adopt external terminal lookup failed for ${address}`, cause);
      }
    }
    const cwd = nonEmptyText(terminal?.cwd) ?? nonEmptyText(detail.value.foreground?.cwd);
    const repoKey =
      nonEmptyText(labels.repo_display_name) ??
      (cwd !== undefined ? cwd.split(/[\\/]+/).filter((segment) => segment.length > 0).pop() : undefined);
    const upserted = upsertActorIdentity({
      actorId: address,
      address,
      alias,
      ...(duty !== undefined ? { duty } : {}),
      adoptionMode: "adopted_external",
      ...(detail.value.title !== null ? { displayName: detail.value.title } : {}),
      ...(repoKey !== undefined ? { repoKey } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      role: sceneActorRoleOrExternal(sessionRole),
      ...(input.factoryId !== undefined ? { factoryId: input.factoryId } : {}),
    });
    return upserted;
  };

  const listActorExchanges = async (
    filter?: ListActorExchangesFilter,
  ): Promise<readonly SceneExchangeRecordIR[]> => {
    await ready;
    const handle = db;
    if (handle === null) return [];
    return listActorExchangeRows(handle, filter);
  };

  const sendToAlias = async (
    input: SendToAliasRequest,
  ): Promise<AliasRouteResult<SendToAliasResult>> => {
    await ready;
    if (input.text.trim().length === 0) return { ok: false, code: "INVALID_INPUT" };
    const handle = db;
    if (handle === null) return { ok: false, code: "IO_FAILED" };
    const alias = normalizeAlias(input.alias);
    if (alias.length === 0) return { ok: false, code: "UNKNOWN_ALIAS" };
    const identity = findActorIdentityByAlias(handle, alias);
    if (identity === null) return { ok: false, code: "UNKNOWN_ALIAS" };

    let liveTerminals: readonly HcTerminal[] = [];
    const liveDetails = new Map<string, HcTerminalDetail>();
    const listAll = factoryExec.listAllHcTerminals;
    const detailFn = factoryExec.getHcTerminalDetail;
    if (typeof listAll === "function") {
      try {
        const listed = await listAll.call(factoryExec);
        if (listed.ok) {
          liveTerminals = listed.value.terminals.filter((terminal) => {
            const state = terminal.state ?? "";
            return state !== "finished" && state !== "exited" && state !== "closed";
          });
          if (typeof detailFn === "function") {
            for (const terminal of liveTerminals) {
              try {
                const detail = await detailFn.call(factoryExec, terminal.address);
                if (detail.ok) liveDetails.set(terminal.address, detail.value);
              } catch (cause) {
                report(`sendToAlias detail lookup failed for ${terminal.address}`, cause);
              }
            }
          }
        }
      } catch (cause) {
        report("sendToAlias terminal listing failed", cause);
      }
    }
    let matchingLiveAliases = 0;
    for (const terminal of liveTerminals) {
      const labelAlias = liveDetails.get(terminal.address)?.labels["mstar.alias"];
      if (labelAlias !== undefined && normalizeAlias(labelAlias) === alias) matchingLiveAliases += 1;
    }
    if (matchingLiveAliases > 1) return { ok: false, code: "AMBIGUOUS_ALIAS" };
    if (identity.adoptionMode === "readonly_external") {
      return { ok: false, code: "UNADOPTED_EXTERNAL" };
    }
    const address = identity.address ?? identity.actorId;
    const liveTarget = liveTerminals.find((terminal) => terminal.address === address);
    if (
      takingOverKeys.has(identity.actorId) ||
      (identity.address !== undefined && takingOverKeys.has(identity.address)) ||
      (liveTarget?.status ?? "").toLowerCase().includes("taking_over")
    ) {
      return { ok: false, code: "TAKING_OVER" };
    }
    let targetDetail = liveDetails.get(address);
    if (
      targetDetail === undefined &&
      identity.adoptionMode === "managed" &&
      typeof detailFn === "function"
    ) {
      try {
        const detail = await detailFn.call(factoryExec, address);
        if (detail.ok) targetDetail = detail.value;
      } catch (cause) {
        report(`sendToAlias target detail lookup failed for ${address}`, cause);
      }
    }
    let sent: boolean;
    if (identity.adoptionMode === "managed") {
      const tracked =
        trackedDispatches.get(identity.actorId) ??
        [...trackedDispatches.values()].find(
          (item) => item.workerAddress === address || item.dispatchId === identity.actorId,
        );
      const expectedFactoryId =
        tracked?.factoryId ?? nonEmptyText(targetDetail?.labels.factory_id);
      const expectedDispatchId =
        tracked?.dispatchId ?? nonEmptyText(targetDetail?.labels.dispatch_id);
      if (expectedFactoryId === undefined || expectedDispatchId === undefined) {
        return { ok: false, code: "WORKER_NOT_FOUND" };
      }
      const result = await factoryExec.sendToWorker({
        address,
        expectedFactoryId,
        expectedDispatchId,
        text: input.text,
        ...(input.onlyIfStatus !== undefined ? { onlyIfStatus: input.onlyIfStatus } : {}),
      });
      if (!result.ok) return { ok: false, code: result.code };
      if (result.value.sent !== true) return { ok: false, code: "IO_FAILED" };
      sent = true;
    } else {
      const sendAdopted = factoryExec.sendToAdoptedTerminal;
      if (typeof sendAdopted !== "function") return { ok: false, code: "IO_FAILED" };
      const result = await sendAdopted.call(factoryExec, {
        address,
        text: input.text,
        ...(input.onlyIfStatus !== undefined ? { onlyIfStatus: input.onlyIfStatus } : {}),
        ...(identity.hcLabelSynced === true ? { expectedAlias: identity.alias } : {}),
        ...(identity.cwd !== undefined && identity.cwd.length > 0
          ? { expectedCwd: identity.cwd }
          : {}),
      });
      if (!result.ok) return { ok: false, code: result.code };
      if (result.value.sent !== true) return { ok: false, code: "IO_FAILED" };
      sent = true;
    }
    const recorded = recordActorExchange(handle, {
      fromActorId: "hub-chief",
      toActorId: address,
      fromAlias: "chief",
      toAlias: identity.alias,
      protocol: "chief_route",
      kind: classifyExchangeKind(input.text),
      summary: summarizeExchange(input.text),
      body: redact(input.text),
      source: "chief_route",
      occurredAtMs: now(),
    });
    if (recorded.inserted) {
      emitSceneEvent({
        kind: "exchange_observed",
        occurredAtMs: now(),
        actorId: "hub-chief",
        relatedActorId: address,
        fromActorId: "hub-chief",
        toActorId: address,
        exchangeId: recorded.record.id,
        exchangeKind: recorded.record.kind,
        protocol: "chief_route",
        label: recorded.record.summary,
      });
    }
    return {
      ok: true,
      value: { sent, exchangeId: recorded.record.id, actorId: address, alias: identity.alias },
    };
  };

  async function refreshProjectHarnessState(factoryIdValue?: FactoryId): Promise<void> {
    await ready;
    const handle = db;
    if (disposed || handle === null) return;
    const targetIds =
      factoryIdValue !== undefined
        ? [factoryIdValue]
        : store.listFactories().map((factory) => factory.id);
    if (targetIds.length === 0) {
      const legacy = ensureMstarViewBridge();
      if (legacy !== null) {
        try {
          await legacy.refresh();
          await legacy.attachWatch();
        } catch (cause) {
          report("harness state refresh failed", cause);
        }
      }
      return;
    }
    for (const targetId of targetIds) {
      if (disposed) return;
      const entries = ensureFactoryMstarViewBridges(targetId);
      if (entries.length === 0) continue;
      for (const entry of entries) {
        if (disposed) return;
        try {
          const refreshed = await entry.bridge.refresh();
          await entry.bridge.attachWatch();
          if (!refreshed.ok) continue;
          applyHarnessSnapshot(targetId, refreshed.snapshot, entry.repoHandle);
          startWatchPump();
        } catch (cause) {
          report(
            `harness state refresh failed for ${targetId}${entry.repoHandle !== undefined ? `:${entry.repoHandle}` : ""}`,
            cause,
          );
        }
      }
    }
  }

  const readActorTail = async (input: {
    address: string;
    lines?: number;
  }): Promise<FactoryExecResult<{ address: string; text: string }>> => {
    await ready;
    const rawAddress = typeof input.address === "string" ? input.address.trim() : "";
    if (rawAddress.length === 0) return { ok: false, code: "INVALID_INPUT" };
    const address = rawAddress;
    const requested = input.lines;
    const lines =
      typeof requested === "number" && Number.isFinite(requested)
        ? Math.max(1, Math.min(ACTOR_TAIL_MAX_LINES, Math.trunc(requested)))
        : ACTOR_TAIL_DEFAULT_LINES;
    const fn = factoryExec.readHcTerminalTail;
    if (typeof fn !== "function") return { ok: false, code: "HC_UNAVAILABLE" };
    try {
      const result = await fn.call(factoryExec, { address, lines });
      if (!result.ok) return result;
      return {
        ok: true,
        value: {
          address: nonEmptyText(result.value.address) ?? address,
          text: sanitizeActorTail(result.value.text, lines),
        },
      };
    } catch (cause) {
      report(`readActorTail failed for ${address}`, cause);
      return { ok: false, code: "HC_UNAVAILABLE" };
    }
  };

  const launchFactoryOrche = async (input: {
    factoryId: FactoryId;
    repoHandle?: string;
    task: string;
    name?: string;
    parentAddress?: string;
  }): Promise<IntentDispatchOutcome> => {
    await ready;
    if (disposed) return { ok: false, code: "IO_FAILED" };
    const task = input.task.trim();
    if (task.length === 0 || store.getFactory(input.factoryId) === undefined) {
      return { ok: false, code: "INVALID_INPUT" };
    }
    const ids = nextIntentContext(input.factoryId);
    const base = options.intentContext?.(input.factoryId, ids) ?? null;
    let resolvedProfile: WorkerProfile;
    let resolvedTemplateName: string | undefined;
    if (base !== null && isWorkerProfile(base.workerProfile)) {
      resolvedProfile = base.workerProfile;
      resolvedTemplateName = base.templateName;
    } else if (options.intentContext === undefined) {
      resolvedProfile = "omp";
    } else {
      const fallback = await resolveTemplateDispatchFallback();
      if (fallback === null) {
        onAlarm("WORKER_PROFILE_UNSUPPORTED", input.factoryId);
        return {
          ok: false,
          code: "WORKER_PROFILE_UNSUPPORTED",
          message: UNSUPPORTED_WORKER_PROFILE_MESSAGE,
        };
      }
      resolvedProfile = fallback.workerProfile;
      resolvedTemplateName = fallback.templateName;
    }
    const context: IntentDispatchContext = {
      ...(base ?? ids),
      workerProfile: resolvedProfile,
      ...(resolvedTemplateName !== undefined ? { templateName: resolvedTemplateName } : {}),
      ...(input.repoHandle !== undefined ? { repoHandle: input.repoHandle } : {}),
      ...(input.name !== undefined ? { workerName: input.name } : {}),
      ...(input.parentAddress !== undefined ? { parentAddress: input.parentAddress } : {}),
    };
    const text = [
      "```mstar-intent",
      JSON.stringify({ v: 1, action: "dispatch", cell_id: context.cellId, task }),
      "```",
    ].join("\n");
    const outcome = await dispatchIntent(input.factoryId, context, text);
    if (!outcome.ok && outcome.code.startsWith("INTENT_")) onAlarm(outcome.code, input.factoryId);
    return outcome;
  };

  interface DecisionMetadata {
    readonly source: "outbox" | "alarm" | "mstar_view";
    readonly optionId: string;
    readonly targetActorId?: string;
    readonly targetAlias?: string;
    readonly bundleId?: string;
    readonly key?: string;
    readonly revision?: string | number;
    readonly factoryId?: string;
    readonly repoHandle?: string;
    readonly kind?: string;
    readonly supersedesDecisionId?: string;
    readonly viewRequired: boolean;
    readonly viewSettled: boolean;
    readonly deliveredToOrche: boolean;
    readonly title: string;
  }
  const decisionMetadata = new Map<string, DecisionMetadata>();
  const acknowledgeDecision = async (input: {
    decisionId: string;
    optionId: string;
    source: "outbox" | "alarm" | "mstar_view";
    targetActorId?: string;
    note?: string;
  }): Promise<{
    ok: boolean;
    acknowledged: boolean;
    deliveredToOrche: boolean;
    deliveryCode?: string;
    message: string;
  }> => {
    await ready;
    const handle = db;
    const fail = (deliveryCode: string, message: string) => ({
      ok: false,
      acknowledged: false,
      deliveredToOrche: false,
      deliveryCode,
      message,
    });
    if (handle === null) return fail("IO_FAILED", "Hub 存储不可用，未记录拍板");
    const decisionId = nonEmptyText(input.decisionId);
    const optionId = nonEmptyText(input.optionId);
    if (decisionId === undefined || optionId === undefined) {
      return fail("INVALID_INPUT", "缺少 decisionId 或 optionId，未记录拍板");
    }
    if (input.source !== "outbox" && input.source !== "alarm" && input.source !== "mstar_view") {
      return fail("INVALID_INPUT", "未知的决策来源，未记录拍板");
    }
    let acknowledged = false;
    let title = decisionId;
    let optionLabel: string | undefined;
    let targetAlias: string | undefined;
    let targetActorId = nonEmptyText(input.targetActorId);
    let viewFailure: { readonly code: string; readonly message: string } | null = null;
    let activeMeta: DecisionMetadata | undefined;
    const priorMeta = decisionMetadata.get(decisionId);
    try {
      if (input.source === "outbox") {
        const card = listUnacknowledgedOutboxCards(handle, 500).find(
          (item) => item.cardId === decisionId,
        );
        if (card === undefined) {
          if (priorMeta === undefined || priorMeta.source !== "outbox") {
            return fail("NOT_FOUND", "未找到待拍板决策（可能已处理），未记录拍板");
          }
          // Retry after deferred acknowledgement: ledger already settled; only incomplete steps retry.
          if (priorMeta.optionId !== optionId) {
            return fail("INVALID_OPTION", `选项 ${optionId} 不属于该决策，未记录拍板`);
          }
          acknowledged = true;
          title = priorMeta.title;
          targetActorId = targetActorId ?? priorMeta.targetActorId;
          targetAlias = priorMeta.targetAlias;
          optionLabel = optionId;
          activeMeta = priorMeta;
        } else {
          const chosen = card.options?.find((item) => item.id === optionId);
          if (card.options !== null && card.options !== undefined && card.options.length > 0 && chosen === undefined) {
            return fail("INVALID_OPTION", `选项 ${optionId} 不属于该决策，未记录拍板`);
          }
          title = card.conclusion;
          optionLabel = chosen?.label;
          const inbox = listInboxEvents(handle, { limit: 200 }).find((event) =>
            inboxPayloadMatchesCard(
              parseEventPayload(event.payloadJson),
              card.cardId,
              event.eventId,
              event.dedupeKey,
            ),
          );
          const payload = inbox === undefined ? null : parseEventPayload(inbox.payloadJson);
          targetAlias = targetAliasFromPayload(payload);
          if (targetActorId === undefined) {
            targetActorId = readPayloadString(payload, [
              "targetActorId",
              "target_actor_id",
              "actorId",
              "actor_id",
            ]);
          }
          const cardBundleId =
            nonEmptyText(card.bundleId ?? undefined) ??
            readPayloadString(payload, ["bundleId", "bundle_id"]);
          const key =
            readPayloadString(payload, ["decisionKey", "decision_key", "key"]) ?? card.cardId;
          const revision = readPayloadRevision(payload) ?? "1";
          const factoryIdValue = card.factoryId ?? undefined;
          const repoHandleValue = readPayloadString(payload, ["repoHandle", "repo_handle"]);
          const kindValue = readPayloadString(payload, ["kind", "decisionKind", "decision_kind"]);
          const supersedesValue = readPayloadString(payload, [
            "supersedesDecisionId",
            "supersedes_decision_id",
            "supersedes",
            "activeDecisionId",
            "latestDecisionId",
          ]);
          acknowledged = acknowledgeOutboxCard(handle, card.cardId, now());
          if (!acknowledged) {
            return fail("ALREADY_ACKNOWLEDGED", "该决策已被处理，未重复落账");
          }
          const viewRequired = cardBundleId !== undefined && options.mstarView != null;
          activeMeta = {
            source: "outbox",
            optionId,
            ...(targetActorId !== undefined ? { targetActorId } : {}),
            ...(targetAlias !== undefined ? { targetAlias } : {}),
            ...(cardBundleId !== undefined ? { bundleId: cardBundleId } : {}),
            key,
            revision,
            ...(factoryIdValue !== undefined ? { factoryId: factoryIdValue } : {}),
            ...(repoHandleValue !== undefined ? { repoHandle: repoHandleValue } : {}),
            ...(kindValue !== undefined ? { kind: kindValue } : {}),
            ...(supersedesValue !== undefined ? { supersedesDecisionId: supersedesValue } : {}),
            viewRequired,
            viewSettled: !viewRequired,
            deliveredToOrche: false,
            title,
          };
          decisionMetadata.set(decisionId, activeMeta);
        }

        // I-000427: Write MStar View BEFORE notifying orchestrator; on failure never sendToAlias.
        if (activeMeta.viewRequired && !activeMeta.viewSettled) {
          const bundleIdValue = activeMeta.bundleId;
          if (bundleIdValue === undefined || !isValidExactBundle(bundleIdValue)) {
            viewFailure = { code: "INVALID_BUNDLE", message: "看板回写失败：bundleId 非精确标识，未回写 MStar View" };
          } else {
            let bridge: MstarViewBridge | null = null;
            if (activeMeta.repoHandle !== undefined) {
              bridge = activeMstarViewBridge(activeMeta.factoryId ?? "hub", activeMeta.repoHandle);
            } else {
              for (const entry of activeViewBridges()) {
                if (activeMeta.factoryId !== undefined && entry.factoryId !== activeMeta.factoryId) continue;
                const pending = readMstarPendingDecisions(entry.bridge.lastSnapshot());
                if (pending.some((item) => item.bundleId === bundleIdValue && item.key === activeMeta!.key)) {
                  bridge = entry.bridge;
                  break;
                }
                if (bridge === null && pending.some((item) => item.bundleId === bundleIdValue)) {
                  bridge = entry.bridge;
                }
              }
              if (bridge === null) {
                bridge = activeMstarViewBridge(activeMeta.factoryId ?? "hub");
              }
            }
            if (bridge === null) {
              viewFailure = {
                code: "MSTAR_VIEW_DECIDE_FAILED",
                message: "看板回写失败：该项目未绑定可用仓库，无法回写 MStar View",
              };
            } else {
              const decided = await bridge.decide(
                buildMstarDecideParams({
                  bundle: bundleIdValue,
                  key: activeMeta.key ?? decisionId,
                  revision: activeMeta.revision ?? "1",
                  optionId,
                  ...(activeMeta.kind !== undefined ? { kind: activeMeta.kind } : {}),
                  ...(input.note !== undefined ? { note: input.note } : {}),
                  ...(activeMeta.supersedesDecisionId !== undefined
                    ? { supersedesDecisionId: activeMeta.supersedesDecisionId }
                    : {}),
                }),
              );
              if (!decided.ok) {
                viewFailure = { code: decided.code, message: "看板回写失败，请稍后重试" };
              } else {
                activeMeta = { ...activeMeta, viewSettled: true };
                decisionMetadata.set(decisionId, activeMeta);
              }
            }
          }
          if (viewFailure !== null) {
            return {
              ok: false,
              acknowledged: true,
              deliveredToOrche: activeMeta.deliveredToOrche,
              deliveryCode: viewFailure.code,
              message: `已落账；${redact(viewFailure.message)}；未向工头发送回流消息`,
            };
          }
        }
      } else if (input.source === "alarm") {
        const alarm = listForemanAlarms(handle).find((item) => item.alarmId === decisionId);
        if (alarm === undefined) {
          return fail("NOT_FOUND", "未找到对应告警，未记录确认");
        }
        title = alarm.reason;
        if (alarm.acknowledgedAt !== null) {
          if (priorMeta === undefined || priorMeta.source !== "alarm") {
            return fail("ALREADY_ACKNOWLEDGED", "该告警已确认，未重复落账");
          }
          // Retry: ledger already settled, keep acknowledged true for delivery retry.
          acknowledged = true;
          activeMeta = priorMeta;
        } else {
          acknowledged = acknowledgeForemanAlarm(handle, decisionId, now());
          if (!acknowledged) {
            return fail("ALREADY_ACKNOWLEDGED", "该告警已确认，未重复落账");
          }
          activeMeta = {
            source: "alarm",
            optionId,
            viewRequired: false,
            viewSettled: true,
            deliveredToOrche: false,
            title,
          };
          decisionMetadata.set(decisionId, activeMeta);
        }
      } else {
        if (options.mstarView == null) {
          return fail("MSTAR_VIEW_DECIDE_FAILED", "MStar View 桥接未启用，未记录拍板");
        }
        // Prefer the exact (factory, repo) bridge whose pending snapshot contains this decision.
        let matchedEntry: {
          readonly bridge: MstarViewBridge;
          readonly factoryId?: string;
          readonly repoHandle?: string;
        } | null = null;
        for (const entry of activeViewBridges()) {
          if (
            readMstarPendingDecisions(entry.bridge.lastSnapshot()).some(
              (entryItem) => entryItem.id === decisionId,
            )
          ) {
            matchedEntry = entry;
            break;
          }
        }
        const bridge =
          matchedEntry?.bridge ??
          activeMstarViewBridge(priorMeta?.factoryId, priorMeta?.repoHandle);
        const snapshotItem =
          bridge === null
            ? undefined
            : readMstarPendingDecisions(bridge.lastSnapshot()).find((entry) => entry.id === decisionId);
        if (bridge === null || bridge.lastSnapshot() === null) {
          const refreshed = bridge === null ? null : await bridge.refresh();
          if (refreshed !== null && !refreshed.ok) {
            return fail(refreshed.code, `MStar View 刷新失败：${redact(refreshed.message)}`);
          }
        }
        const item =
          snapshotItem ??
          (bridge === null
            ? undefined
            : readMstarPendingDecisions(bridge.lastSnapshot()).find((entry) => entry.id === decisionId));
        const meta = decisionMetadata.get(decisionId);
        if (item === undefined && meta === undefined) {
          if (bridge === null) {
            return fail("MSTAR_VIEW_DECIDE_FAILED", "MStar View 桥接不可用，未记录拍板");
          }
          return fail("NOT_FOUND", "MStar View 中未找到该待拍板决策（请先刷新），未记录拍板");
        }
        if (item !== undefined) {
          if (item.options.length > 0 && !item.options.some((entry) => entry.id === optionId)) {
            return fail("INVALID_OPTION", `选项 ${optionId} 不属于该决策，未记录拍板`);
          }
          title = item.title;
          optionLabel = item.options.find((entry) => entry.id === optionId)?.label;
          if (item.bundleId === undefined || !isValidExactBundle(item.bundleId)) {
            return fail("INVALID_BUNDLE", "该决策缺少精确的 bundleId，未回写 MStar View");
          }
        } else {
          if (meta!.optionId !== optionId && meta!.viewSettled) {
            return fail("INVALID_OPTION", `选项 ${optionId} 不属于该决策，未记录拍板`);
          }
          title = meta!.title;
          if (meta!.bundleId === undefined || !isValidExactBundle(meta!.bundleId)) {
            return fail("INVALID_BUNDLE", "该决策缺少精确的 bundleId，未回写 MStar View");
          }
        }
        const bundleIdValue = item?.bundleId ?? meta!.bundleId!;
        const keyValue = item?.key ?? meta?.key ?? item?.id ?? decisionId;
        const revisionValue = item?.revision ?? meta?.revision ?? "1";
        const kindValue = item?.kind ?? meta?.kind;
        const supersedesValue = item?.supersedesDecisionId ?? meta?.supersedesDecisionId;
        const factoryIdValue = matchedEntry?.factoryId ?? meta?.factoryId;
        const repoHandleValue = matchedEntry?.repoHandle ?? meta?.repoHandle;

        if (meta?.source === "mstar_view" && meta.viewSettled) {
          activeMeta = meta;
          acknowledged = true;
        } else {
          if (bridge === null) {
            return fail("MSTAR_VIEW_DECIDE_FAILED", "MStar View 桥接不可用，未记录拍板");
          }
          const decided = await bridge.decide(
            buildMstarDecideParams({
              bundle: bundleIdValue,
              key: keyValue,
              revision: revisionValue,
              optionId,
              ...(kindValue !== undefined ? { kind: kindValue } : {}),
              ...(input.note !== undefined ? { note: input.note } : {}),
              ...(supersedesValue !== undefined ? { supersedesDecisionId: supersedesValue } : {}),
            }),
          );
          if (!decided.ok) {
            return fail(
              decided.code === "IO_FAILED" ? "MSTAR_VIEW_DECIDE_FAILED" : decided.code,
              `MStar View 回写失败：${redact(decided.message)}`,
            );
          }
          activeMeta = {
            source: "mstar_view",
            optionId,
            bundleId: bundleIdValue,
            key: keyValue,
            revision: revisionValue,
            ...(factoryIdValue !== undefined ? { factoryId: factoryIdValue } : {}),
            ...(repoHandleValue !== undefined ? { repoHandle: repoHandleValue } : {}),
            ...(kindValue !== undefined ? { kind: kindValue } : {}),
            ...(supersedesValue !== undefined ? { supersedesDecisionId: supersedesValue } : {}),
            viewRequired: true,
            viewSettled: true,
            deliveredToOrche: false,
            title,
          };
          decisionMetadata.set(decisionId, activeMeta);
          acknowledged = true;
        }
      }

      if (activeMeta?.deliveredToOrche === true) {
        return {
          ok: true,
          acknowledged,
          deliveredToOrche: true,
          message: "已落账并送达工头",
        };
      }

      const normalizedAlias = targetAlias !== undefined ? normalizeAlias(targetAlias) : "";
      let identity: ActorIdentity | null = null;
      if (targetActorId !== undefined) identity = findActorIdentityForActor(handle, targetActorId);
      if (identity === null && normalizedAlias.length > 0) {
        identity = findActorIdentityByAlias(handle, normalizedAlias);
      }
      let deliveredToOrche = false;
      let deliveryCode: string | undefined;
      let deliveryMessage: string;
      if (identity === null) {
        if (targetActorId !== undefined) {
          deliveryCode = "UNCLAIMED";
          deliveryMessage = `已落账；目标工头 ${redact(targetActorId)} 未认领，未发送回流消息`;
        } else if (normalizedAlias.length > 0) {
          deliveryCode = "UNKNOWN_ALIAS";
          deliveryMessage = `已落账；未找到别名 @${redact(normalizedAlias)} 对应的工头，未发送回流消息`;
        } else {
          deliveryCode = "NO_ORCH";
          deliveryMessage = "已落账；该决策未关联等待中的工头，未发送回流消息";
        }
      } else {
        const note = input.note?.trim();
        const sendText = [
          `老板已拍板：${redact(title)}`,
          `选项：${optionId}${optionLabel !== undefined && optionLabel !== optionId ? `（${redact(optionLabel)}）` : ""}`,
          `决策：${redact(decisionId)}`,
          ...(note !== undefined && note.length > 0 ? [`备注：${redact(note)}`] : []),
        ].join("\n");
        const sent = await sendToAlias({ alias: identity.alias, text: sendText });
        if (sent.ok && sent.value.sent) {
          deliveredToOrche = true;
          if (activeMeta !== undefined) {
            activeMeta = { ...activeMeta, deliveredToOrche: true };
            decisionMetadata.set(decisionId, activeMeta);
          }
          deliveryMessage = `已落账并送达 @${redact(identity.alias)}`;
        } else {
          deliveryCode = sent.ok ? "IO_FAILED" : sent.code;
          deliveryMessage = `已落账；发送到 @${redact(identity.alias)} 暂缓，可稍后重试`;
        }
      }
      return {
        ok: true,
        acknowledged,
        deliveredToOrche,
        ...(deliveredToOrche || deliveryCode === undefined ? {} : { deliveryCode }),
        message: deliveryMessage,
      };
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      report("acknowledgeDecision failed", cause);
      return {
        ok: false,
        acknowledged,
        deliveredToOrche: false,
        deliveryCode: "IO_FAILED",
        message: `拍板处理异常：${redact(detail)}`,
      };
    }
  };

  const setHcLabelSyncEnabled = async (enabled: boolean): Promise<boolean> => {
    hcLabelSyncEnabled = enabled;
    const dataDir = resolveDataDir();
    if (dataDir === null) return true;
    const existing: StoredPreferences | null = await readPreferences(dataDir, options.preferencesIo);
    const merged: StoredPreferences = {
      selectedEngineId: existing?.selectedEngineId ?? "",
      ...(existing?.model !== undefined ? { model: existing.model } : {}),
      syncHcLabels: enabled,
    };
    return writePreferences(dataDir, merged, options.preferencesIo);
  };

  const hub: LiveHub = {
    get bus() {
      return bus;
    },
    get store() {
      return store;
    },
    get episodes() {
      return episodes;
    },
    get reasoner() {
      return reasoner;
    },
    get factoryExec() {
      return factoryExec;
    },
    get attentionGate() {
      return attentionGate;
    },
    get scheduler() {
      return scheduler;
    },
    get hcEvents() {
      return hcEvents;
    },
    get externalHcEvents() {
      return externalHcEvents;
    },
    get outboxIngestor() {
      return outboxIngestors.values().next().value ?? null;
    },
    get mstarViewBridge() {
      return ensureMstarViewBridge();
    },
    activeWork: () => {
      let total = episodes?.inFlight() ?? 0;
      if (chiefInFlight) total += 1;
      if (compactor?.inFlight() === true) total += 1;
      if (inboxPump !== null) total += 1;
      if (outboxPump !== null) total += 1;
      return total;
    },
    whenReady: () =>
      ready.then(() => {
        if (mountFailure !== null) throw new Error(mountFailure);
      }),
    turnActive: () => episodes?.turnActive() ?? false,
    drain,
    resume,
    dispose,
    listFactories: () => store.listFactories(),
    createFactory: async (name) => {
      await ready;
      if (db === null) return null;
      const trimmed = name.trim();
      if (trimmed.length === 0 || trimmed.length > 80) return null;
      const created = createFactoryDomain({ name: trimmed });
      if (!created.ok) return null;
      try {
        await prepareFactory(created.value.id);
        store.putFactory(created.value);
        openDefaultFactoryMind(created.value.id);
        if (eventCoreEnabled && !disposed) await startFactoryOutbox(created.value.id);
        return created.value;
      } catch (cause) {
        report("factory creation failed", cause);
        return null;
      }
    },
    prepareFactory,
    readConversation: async (factoryId) => {
      const handle = db;
      if (handle === null) return null;
      const factory = store.getFactory(factoryId);
      if (factory === undefined) return null;
      const turn = (await episodes?.conversationState?.(factoryId)) ?? { inFlight: false, humanSequence: null };
      const projection = projectConversation(listArchiveEntries(handle, factoryId));
      if (!projection.ok) return null;
      return { factoryName: redact(factory.name), entries: projection.entries, turn };
    },
    sendMessage: async (factoryId, text) => {
      const trimmed = text.trim();
      if (trimmed.length === 0) return { status: "refused", reason: "unmeasurable" };
      const turn = episodes?.turn;
      if (turn === undefined) return { status: "refused", reason: "unavailable" };
      turnCounter += 1;
      const turnId = `${factoryId}:${Date.now()}:${turnCounter}`;
      return turn({ factoryId, turnId, text: trimmed });
    },
    sendChiefMessage: (text) => admitChiefTurn(text, "user"),
    listChiefMessages: () => {
      const handle = db;
      if (handle === null) return [];
      try {
        return listChiefMessages(handle);
      } catch (cause) {
        report("hub chief messages read failed", cause);
        return [];
      }
    },
    readChiefConversation: async () => {
      await ready;
      const handle = db;
      if (handle === null) return null;
      const entries = listChiefMessages(handle);
      let humanSequence: number | null = null;
      for (const entry of entries) {
        if (entry.role === "human") humanSequence = entry.sequence;
      }
      return {
        factoryName: resolveAssistantName(),
        entries,
        turn: { inFlight: chiefInFlight, humanSequence },
      };
    },
    cancelChiefTurn: async () => {
      const controller = chiefAbort;
      if (controller !== null) controller.abort();
      const session = chiefSession;
      if (session !== null) {
        try {
          session.cancel();
        } catch (cause) {
          report("hub chief cancel failed", cause);
        }
      }
      const pending = chiefTurn;
      if (pending !== null) {
        try {
          await pending;
        } catch (cause) {
          report("hub chief cancel failed", cause);
        }
      }
    },
    setChiefSelectedFactory: (factoryId) => {
      chiefSelectedFactoryId = factoryId;
    },
    cancelTurn: async (factoryId) => {
      await episodes?.cancelTurn?.(factoryId);
    },
    listAlarms: () => {
      const handle = db;
      return handle === null ? [] : listForemanAlarms(handle);
    },
    acknowledgeAlarm: (alarmId) => {
      const handle = db;
      return handle === null ? false : acknowledgeForemanAlarm(handle, alarmId, now());
    },
    listModels: async () => {
      await ready;
      const brainPort = port;
      if (brainPort?.listModels === undefined) {
        return { ok: false, code: "UNSUPPORTED", message: "the brain port does not list models" };
      }
      return brainPort.listModels(target);
    },
    advertisedModels: async (factoryId) => {
      await ready;
      const advertise = episodes?.advertisedModels;
      if (advertise === undefined) {
        return { ok: false, code: "UNSUPPORTED", message: "no episode service advertises models" };
      }
      return advertise.call(episodes, factoryId);
    },
    currentModel: async (factoryId) => {
      await ready;
      const current = episodes?.currentModel;
      if (current === undefined) {
        return { ok: false, code: "UNSUPPORTED", message: "no episode service reports a current model" };
      }
      return current.call(episodes, factoryId);
    },
    ensureIntentSchema: () => {
      const handle = db;
      if (handle !== null) ensureIntentTables(handle);
    },
    attachRepo: async (path, factoryIdValue) => {
      const result = await factoryExec.attachRepo(path);
      if (result.ok) {
        mountedRepos.set(result.value.repoHandle, result.value);
        repoFactories.set(result.value.repoHandle, factoryIdValue ?? null);
        const handle = db;
        if (handle !== null) {
          upsertRepoMount(handle, {
            repoHandle: result.value.repoHandle,
            path,
            factoryId: factoryIdValue ?? null,
            now: now(),
          });
        }
        if (options.mstarView != null && factoryIdValue !== undefined && !disposed) {
          void refreshProjectHarnessState(factoryIdValue).catch((cause) => {
            report("harness state refresh failed", cause);
          });
        }
      }
      return result;
    },
    rehydrateRepos: async (entries) => {
      const result = await factoryExec.rehydrateRepos(entries);
      if (result.ok) {
        const handle = db;
        const pathByHandle = new Map<string, string>();
        const factoryByHandle = new Map<string, string | null>();
        if (handle !== null) {
          for (const row of listRepoMounts(handle)) {
            pathByHandle.set(row.repoHandle, row.path);
            factoryByHandle.set(row.repoHandle, row.factoryId);
          }
        }
        for (const entry of entries) {
          if (entry.path !== undefined) pathByHandle.set(entry.repoHandle, entry.path);
        }
        for (const entry of result.value.results) {
          if (entry.status === "active") {
            mountedRepos.set(entry.repoHandle, entry);
            const boundFactory = factoryByHandle.get(entry.repoHandle);
            if (boundFactory !== undefined) {
              repoFactories.set(entry.repoHandle, boundFactory);
            } else if (!repoFactories.has(entry.repoHandle)) {
              repoFactories.set(entry.repoHandle, null);
            }
            const path = pathByHandle.get(entry.repoHandle);
            if (handle !== null && path !== undefined) {
              upsertRepoMount(handle, {
                repoHandle: entry.repoHandle,
                path,
                factoryId: repoFactories.get(entry.repoHandle) ?? null,
                now: now(),
              });
            }
          } else if (entry.status === "stale") {
            mountedRepos.delete(entry.repoHandle);
            repoFactories.delete(entry.repoHandle);
            if (handle !== null) deleteRepoMount(handle, entry.repoHandle);
          }
          // timeout: retain the persisted row and any existing in-memory mount for a later retry.
        }
      }
      return result;
    },
    verifyRepo: async (handle) => {
      const result = await factoryExec.verifyRepo(handle);
      if (result.ok) {
        mountedRepos.set(result.value.repoHandle, result.value);
        const storeHandle = db;
        const existing =
          storeHandle === null
            ? undefined
            : listRepoMounts(storeHandle).find(
                (entry) => entry.repoHandle === result.value.repoHandle,
              );
        if (!repoFactories.has(result.value.repoHandle)) {
          repoFactories.set(result.value.repoHandle, existing?.factoryId ?? null);
        }
        if (storeHandle !== null && existing !== undefined) {
          upsertRepoMount(storeHandle, {
            repoHandle: result.value.repoHandle,
            path: existing.path,
            factoryId: repoFactories.get(result.value.repoHandle) ?? null,
            now: now(),
          });
        }
      }
      return result;
    },
    detachRepo: async (handle) => {
      const result = await factoryExec.detachRepo(handle);
      if (result.ok) {
        const boundFactory = repoFactories.get(handle) ?? null;
        mountedRepos.delete(handle);
        repoFactories.delete(handle);
        const storeHandle = db;
        if (storeHandle !== null) deleteRepoMount(storeHandle, handle);
        for (const [key, entry] of Array.from(mstarViewBridges.entries())) {
          if (entry.repoHandle === handle) {
            mstarViewBridges.delete(key);
            void entry.bridge.dispose().catch((cause) => {
              report(`mstar view bridge dispose failed for ${key}`, cause);
            });
          }
        }
        if (boundFactory !== null) {
          const perRepo = harnessSnapshotsByFactory.get(boundFactory);
          if (perRepo !== undefined) {
            perRepo.delete(handle);
            if (perRepo.size === 0) {
              harnessSnapshotsByFactory.delete(boundFactory);
              harnessSummaryByFactory.delete(boundFactory);
            } else {
              let activeWorkflows = 0;
              let pendingBundleCount = 0;
              let pendingDecisionCount = 0;
              let updatedAtMs = 0;
              let allSnapshot = true;
              for (const entry of perRepo.values()) {
                activeWorkflows += countActiveWorkflows(entry.execution);
                pendingBundleCount += countPendingBundles(entry.review);
                pendingDecisionCount += countPendingDecisions(entry.review);
                if (entry.refreshedAt > updatedAtMs) updatedAtMs = entry.refreshedAt;
                if (entry.source !== "snapshot") allSnapshot = false;
              }
              harnessSummaryByFactory.set(boundFactory, {
                activeWorkflows,
                pendingBundleCount,
                pendingDecisionCount,
                updatedAtMs,
                source: allSnapshot ? "snapshot" : "fallback",
              });
            }
          }
        }
      }
      return result;
    },
    listMountedRepos: (factoryIdValue) => {
      const repos = [...mountedRepos.values()];
      if (factoryIdValue === undefined) return repos;
      return repos.filter((repo) => {
        const bound = repoFactories.get(repo.repoHandle);
        return bound === factoryIdValue || bound === null || bound === undefined;
      });
    },
    repoBindingFor: (repoHandle) => {
      const bound = repoFactories.get(repoHandle) ?? null;
      return bound === null ? null : (bound as FactoryId);
    },
    createWorktree: (request) => factoryExec.createWorktree(request),
    openWorktree: (request) => factoryExec.openWorktree(request),
    worktreeStatus: (handle) => factoryExec.worktreeStatus(handle),
    diffSummary: (handle, baseRef) => factoryExec.diffSummary(handle, baseRef),
    worktreeHead: (handle) => factoryExec.worktreeHead(handle),
    removeWorktree: (request) => factoryExec.removeWorktree(request),
    probeHcVersion: () => factoryExec.probeHcVersion(),
    listWorkers: async (request) => {
      const result = await factoryExec.listWorkers(request);
      if (!result.ok) return result;
      let ingestedExit = false;
      for (const tracked of [...trackedDispatches.values()]) {
        if (tracked.factoryId !== request.factoryId) continue;
        const worker = result.value.workers.find(
          (item) => item.labels.dispatch_id === tracked.dispatchId,
        );
        const takingOver =
          takingOverKeys.has(tracked.dispatchId) ||
          takingOverKeys.has(tracked.factoryId) ||
          (tracked.workerAddress !== undefined && takingOverKeys.has(tracked.workerAddress)) ||
          (worker?.address !== undefined && takingOverKeys.has(worker.address));
        // TAKING_OVER pauses automatic head verification and reclaim until handback.
        if (takingOver) continue;
        // Same live-state definition as `workerActivityFor`: finished, exited and closed are gone.
        if (
          worker !== undefined &&
          worker.state !== "finished" &&
          worker.state !== "exited" &&
          worker.state !== "closed"
        ) {
          continue;
        }
        // Stop tracking before awaiting so a concurrent list cannot verify the same dispatch twice.
        trackedDispatches.delete(tracked.dispatchId);
        let verification: WorkerHeadVerification = { ok: false, code: "IO_FAILED" };
        try {
          verification = await verifyWorkerHead(tracked.worktreeHandle, tracked.dispatchId);
        } catch (cause) {
          report("worker exit head verification failed", cause);
        }
        const workerState = worker?.state ?? "absent";
        const addressKey = worker?.address ?? tracked.workerAddress;
        const reclaimProof =
          reclaimProofs.get(tracked.dispatchId) ??
          (addressKey !== undefined ? reclaimProofs.get(addressKey) : undefined) ??
          null;
        reclaimProofs.delete(tracked.dispatchId);
        if (addressKey !== undefined) reclaimProofs.delete(addressKey);
        if (tracked.workerAddress !== undefined) reclaimProofs.delete(tracked.workerAddress);
        const reportBlock = formatWorkerReportBlock(
          `worker ${tracked.dispatchId} state=${workerState} head_check=${verification.ok ? "ok" : verification.code}`,
          reclaimProof,
        );
        try {
          attentionGate.ingest({
            sessionKey: tracked.factoryId,
            factoryId: tracked.factoryId,
            nodeKey: tracked.dispatchId,
            source: "worker",
            eventType: "worker.exited",
            summary: reportBlock.text,
            text: reportBlock.wrappedOutput,
            dedupeKey: `worker.exited:${tracked.factoryId}:${tracked.dispatchId}`,
            payload: {
              dispatchId: tracked.dispatchId,
              state: workerState,
              reclaimStatus: reportBlock.reclaimStatus,
              headOk: verification.ok,
              ...(verification.ok ? {} : { headCode: verification.code }),
            },
            at: now(),
          });
          ingestedExit = true;
        } catch (cause) {
          report("worker exit attention gate ingest failed", cause);
        }
        const storeHandle = db;
        if (storeHandle !== null) {
          try {
            deleteTrackedDispatch(storeHandle, tracked.dispatchId);
          } catch (cause) {
            report("tracked dispatch delete failed", cause);
          }
        }
      }
      if (ingestedExit) flushAttentionGate(true);
      return result;
    },
    readWorker: (request) => factoryExec.readWorker(request),
    formatWorkerReport: (output, reclaimProof) => formatWorkerReportBlock(output, reclaimProof),
    readWorkerReport: async (request, reclaimProof) => {
      const result = await factoryExec.readWorker(request);
      if (!result.ok) return result;
      return { ok: true, value: formatWorkerReportBlock(result.value.text, reclaimProof) };
    },
    sendToWorker: (request) => factoryExec.sendToWorker(request),
    runSession: (request) =>
      factoryExec.runSession !== undefined
        ? factoryExec.runSession(request)
        : Promise.resolve({ ok: false, code: "IO_FAILED" }),
    getWorker: (request) =>
      factoryExec.getWorker !== undefined
        ? factoryExec.getWorker(request)
        : Promise.resolve({ ok: false, code: "IO_FAILED" }),
    rmWorker: (request) =>
      factoryExec.rmWorker !== undefined
        ? factoryExec.rmWorker(request)
        : Promise.resolve({ ok: false, code: "IO_FAILED" }),
    killWorker: async (request) => {
      const result = await factoryExec.killWorker(request);
      if (result.ok) {
        const isTracked =
          request.expectedDispatchId.length > 0 && trackedDispatches.has(request.expectedDispatchId);
        if (isTracked) {
          const proof = extractReclaimProof(result.value);
          reclaimProofs.set(request.address, proof);
          reclaimProofs.set(request.expectedDispatchId, proof);
        }
      }
      return result;
    },
    dispatchIntent,
    listIntents: (factoryIdValue) => {
      const handle = db;
      return handle === null ? [] : listIntentRows(handle, factoryIdValue);
    },
    reconcileLegacyIntents: (factoryIdValue, legacyRows) => {
      const handle = db;
      const foremanRows = handle === null ? [] : listIntentRows(handle, factoryIdValue);
      return reconcileIntentViews(foremanRows, legacyRows, factoryIdValue);
    },
    verifyWorkerHead,
    handoffHeader: (factoryIdValue) => {
      const handle = db;
      return handle === null ? null : loadHandoffHeader(handle, factoryIdValue);
    },
    listCanvasSurfaces: (options) => {
      const handle = db;
      return handle === null ? [] : listCanvasSurfaces(handle, options);
    },
    pinCanvasSurface: (input) => {
      const handle = db;
      if (handle === null) {
        return {
          ok: false,
          code: "CANVAS_SURFACE_UNAVAILABLE",
          message: "The Hub store is not mounted.",
        };
      }
      return upsertCanvasSurface(handle, { ...input, now: now() });
    },
    setCanvasSurfacePinned: (surfaceId, pinned) => {
      const handle = db;
      if (handle === null) {
        return {
          ok: false,
          code: "CANVAS_SURFACE_UNAVAILABLE",
          message: "The Hub store is not mounted.",
        };
      }
      return setCanvasSurfacePinned(handle, surfaceId, pinned, now());
    },
    dismissCanvasSurface: (surfaceId) => {
      const handle = db;
      return handle === null ? false : deleteCanvasSurface(handle, surfaceId);
    },
    hubMind: () => hubMindHandle,
    factoryMind: resolveFactoryMind,
    reviewChiefCandidate,
    absorbChiefCandidates,
    getSceneSnapshot,
    steerActor: async (actorId, prompt) => {
      if (prompt.trim().length === 0) return { ok: false, code: "INVALID_INPUT" };
      await ready;
      const tracked =
        trackedDispatches.get(actorId) ??
        [...trackedDispatches.values()].find((item) => item.workerAddress === actorId);
      const address = tracked?.workerAddress;
      if (tracked === undefined || address === undefined) {
        return { ok: false, code: "WORKER_NOT_FOUND" };
      }
      const result = await factoryExec.sendToWorker({
        address,
        expectedFactoryId: tracked.factoryId,
        expectedDispatchId: tracked.dispatchId,
        text: prompt,
        onlyIfStatus: "working",
      });
      if (!result.ok) return { ok: false, code: result.code };
      if (result.value.sent === true) {
        const handle = db;
        if (handle !== null) {
          const identity = findActorIdentityForActor(handle, address);
          const recorded = recordActorExchange(handle, {
            fromActorId: "hub-chief",
            toActorId: address,
            fromAlias: "chief",
            toAlias: identity?.alias ?? deriveActorAlias({ address }),
            protocol: "steer",
            kind: classifyExchangeKind(prompt),
            summary: summarizeExchange(prompt),
            body: redact(prompt),
            source: "steer",
            occurredAtMs: now(),
          });
          if (recorded.inserted) {
            emitSceneEvent({
              kind: "exchange_observed",
              occurredAtMs: now(),
              actorId: "hub-chief",
              relatedActorId: address,
              fromActorId: "hub-chief",
              toActorId: address,
              exchangeId: recorded.record.id,
              exchangeKind: recorded.record.kind,
              protocol: "steer",
              label: recorded.record.summary,
            });
          }
        }
      }
      return { ok: true, value: { sent: result.value.sent } };
    },
    steerChief: async (prompt) => {
      if (prompt.trim().length === 0) return { ok: false, code: "INVALID_INPUT" };
      await ready;
      let session: ExternalBrainSession | null = null;
      try {
        session = await ensureChiefSession();
      } catch (cause) {
        report("hub chief session open failed", cause);
        return { ok: false, code: "IO_FAILED" };
      }
      if (session === null || session.steer === undefined) return { ok: false, code: "IO_FAILED" };
      try {
        const result = await session.steer(prompt);
        if (!result.ok) {
          recordRefusal(result);
          return { ok: false, code: "IO_FAILED" };
        }
        return { ok: true, value: { sent: true } };
      } catch (cause) {
        report("hub chief steer failed", cause);
        return { ok: false, code: "IO_FAILED" };
      }
    },
    getLatestRefusal: () => latestRefusal,
    clearLatestRefusal: () => {
      latestRefusal = null;
    },
    subscribeSceneEvents: (listener) => {
      sceneListeners.add(listener);
      return () => {
        sceneListeners.delete(listener);
      };
    },
    setTakingOver: async (actorId, flag) => {
      const keys = await takingOverScopeFor(actorId);
      const handle = db;
      if (flag) {
        for (const key of keys) takingOverKeys.add(key);
        if (handle !== null) {
          try {
            upsertTakeoverKeys(handle, keys, now());
          } catch (cause) {
            report("takeover keys persist failed", cause);
          }
        }
      } else {
        for (const key of keys) takingOverKeys.delete(key);
        if (handle !== null) {
          try {
            deleteTakeoverKeys(handle, keys);
          } catch (cause) {
            report("takeover keys delete failed", cause);
          }
        }
        deferredInboxIds.clear();
      }
      emitSceneEvent({
        kind: "takeover_changed",
        occurredAtMs: now(),
        actorId,
        label: flag ? "你正在亲自处理" : "交还给团队",
      });
      if (!flag && eventCoreEnabled && !disposed && !drained) runInboxPump();
      return { ok: true, value: { actorId, takingOver: flag } };
    },
    listAllHcTerminals: async () => {
      const fn = factoryExec.listAllHcTerminals;
      if (typeof fn !== "function") return { ok: false, code: "HC_UNAVAILABLE" };
      try {
        return await fn.call(factoryExec);
      } catch (cause) {
        report("listAllHcTerminals failed", cause);
        return { ok: false, code: "HC_UNAVAILABLE" };
      }
    },
    getHcTerminalDetail: async (address) => {
      const fn = factoryExec.getHcTerminalDetail;
      if (typeof fn !== "function") return { ok: false, code: "HC_UNAVAILABLE" };
      try {
        return await fn.call(factoryExec, address);
      } catch (cause) {
        report("getHcTerminalDetail failed", cause);
        return { ok: false, code: "HC_UNAVAILABLE" };
      }
    },
    herdrFocus: async (address) => {
      const fn = factoryExec.herdrFocus;
      if (typeof fn !== "function") return { ok: false, code: "HERDR_UNAVAILABLE" };
      let result: FactoryExecResult<HerdrFocusResult>;
      try {
        result = await fn.call(factoryExec, address);
      } catch (cause) {
        report("herdrFocus failed", cause);
        return { ok: false, code: "HERDR_UNAVAILABLE" };
      }
      if (result.ok && result.value.focused) {
        const actorId = result.value.address.length > 0 ? result.value.address : address;
        const scope = new Set<string>([actorId, address]);
        for (const candidate of [actorId, address]) {
          for (const key of await takingOverScopeFor(candidate)) scope.add(key);
        }
        for (const key of scope) takingOverKeys.add(key);
        const handle = db;
        if (handle !== null) {
          try {
            upsertTakeoverKeys(handle, scope, now());
          } catch (cause) {
            report("takeover keys persist failed", cause);
          }
        }
        emitSceneEvent({
          kind: "takeover_changed",
          occurredAtMs: now(),
          actorId,
          label: "你正在亲自处理",
        });
      }
      return result;
    },
    listHerdrTemplates: async () => {
      const fn = factoryExec.listHerdrTemplates;
      if (typeof fn !== "function") return { ok: false, code: "HERDR_UNAVAILABLE" };
      try {
        return await fn.call(factoryExec);
      } catch (cause) {
        report("listHerdrTemplates failed", cause);
        return { ok: false, code: "HERDR_UNAVAILABLE" };
      }
    },
    upsertActorIdentity,
    adoptExternalActor,
    listActorExchanges,
    sendToAlias,
    acknowledgeDecision,
    readActorTail,
    launchFactoryOrche,
    refreshProjectHarnessState,
    getMstarViewBridge: (factoryIdValue, repoHandle) =>
      activeMstarViewBridge(factoryIdValue, repoHandle),
    resolveMstarDeeplink,
    getHcLabelSyncEnabled: () => hcLabelSyncEnabled,
    setHcLabelSyncEnabled,
    setChiefModel,
    pendingDecisionCounts,
  };

  sendChiefReport = (text) => admitChiefTurn(text, "event");

  return { hub, ready };
}

export function createSingleProcessHub(options: Partial<SingleProcessHubOptions> = {}): LiveHub {
  return build(options).hub;
}

export function holdSingleProcessHub(options: Partial<SingleProcessHubOptions> = {}): () => void {
  const { hub } = build(options);
  let released = false;
  void hub
    .whenReady()
    .then(() => {
      if (released) {
        void hub.dispose();
        return;
      }
      heldRuntime.add(hub);
    })
    .catch(() => {
      void hub.dispose();
    });
  return () => {
    if (released) return;
    released = true;
    heldRuntime.delete(hub);
    void hub.dispose();
  };
}

/** The most recently held live runtime, or null when none is mounted. */
export function currentSingleProcessHub(): LiveHub | null {
  let current: LiveHub | null = null;
  for (const hub of heldRuntime) current = hub;
  return current;
}

export function hubActivity(): { activeWork(): number; drain(): Promise<void>; resume(): Promise<void> } {
  return {
    activeWork: () => {
      let total = 0;
      for (const hub of heldRuntime) total += hub.activeWork();
      return total;
    },
    drain: async () => {
      for (const hub of [...heldRuntime]) await hub.drain();
    },
    resume: async () => {
      for (const hub of [...heldRuntime]) await hub.resume();
    },
  };
}
