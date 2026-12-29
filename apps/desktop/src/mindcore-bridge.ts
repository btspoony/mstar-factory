/**
 * The single thin adapter binding the Hub's version-neutral `MindcoreClientPort`
 * to the linked `"mindcore"` Native Shell module (`mindcore-nshm`).
 *
 * This is the ONLY file in the repository permitted to import from `"mindcore"`.
 * Enforces all Spike F1/F3 hard rules:
 * - validates `dataDir` + `scope` strictly via `resolveMindDirectory`,
 * - pre-creates `journalDir` and passes it to `MindcoreClient.open` for `read_write`
 *   or omitted mode; omits it (and skips `io.mkdir`) for `read_only` zero-write
 *   isolation and `auto` so `shared_sqlite` supports pure-SQLite `review`,
 * - forwards `mode` (`read_write` / `read_only` / `auto`) verbatim,
 * - queries profile records with `profileSubject: true` (`subj_${mindId}`),
 * - maps `recallContext.maxBytes` directly to `maxTokens` (UTF-8 bytes) and
 *   filters/ranks superseded entries on both `records` and `knowledge`,
 * - serializes `review`, `absorb`, `adopt`, `supersedeKnowledge`,
 *   `revokeKnowledge`, `updateRecord`, and `deleteRecord` writes per `mindId` via an async mutex,
 * - forwards `RoleRequest.outputSchema` verbatim with `reasoningBudget: "low"`
 *   and bounded `maxOutputBytes`, and
 * - translates `MindcoreClient.parseRefusal(error)` into constant-message
 *   `MindcoreResult` failures without leaking host paths or credentials.
 */
import { mkdir } from "fs/promises";
import { MindcoreClient } from "mindcore";
import type {
  AbsorbWriteRequest,
  AbsorbWriteResult,
  AccessModeKind,
  AdoptWriteRequest,
  AdoptWriteResult,
  AdoptionRouteOptions,
  AssembleMindFrameInput,
  CandidatesListInput,
  CaptureWriteRequest,
  CaptureWriteResult,
  ContextPackView,
  CreateMindOptions,
  DeleteRecordWriteRequest,
  DeleteRecordWriteResult,
  DocumentImportRequest,
  DocumentImportResult,
  FrameCompletenessFlagsView,
  FrameProcedureView,
  FrameRuleView,
  FrameTokenMeterView,
  GrantIssueInput,
  GrantIssueResult,
  GrantRevokeInput,
  GrantRevokeResult,
  GrantsListInput,
  GrantsListResult,
  GrantView,
  IngestAnswerInput,
  IngestStatusView,
  IngestStep,
  KnowledgeEntryPageView,
  KnowledgeEntryView,
  KnowledgeHistoryChainView,
  KnowledgeListPageOptions,
  KnowledgeRetiredPageView,
  KnowledgeRetireWriteResult,
  KnowledgeRevokeWriteRequest,
  KnowledgeSupersedeWriteRequest,
  MemoryCandidateView,
  MemoryCandidatesPageView,
  MemoryRecordView,
  MemoryRecordsPageView,
  MindcoreRefusal,
  MindFrameView,
  MindInfo,
  OpenClientOptions,
  ProfileInput,
  ProfileView,
  RecallContextInput,
  RecordsListInput,
  ReviewWriteRequest,
  ReviewWriteResult,
  RunContributions,
  StartIngestRequest,
  UpdateRecordWriteRequest,
  UpdateRecordWriteResult,
} from "mindcore";
import {
  buildCaptureExtensions,
  DEFAULT_INGEST_MAX_OUTPUT_BYTES,
  DEFAULT_RECALL_CONTEXT_MAX_BYTES,
  filterAndRankSuperseded,
  profileSubjectIdFor,
  resolveMindDirectory,
  utf8ByteLength,
  validateKnowledgeReserve,
  validateMindcoreExtensions,
  type MindcoreAbsorbRequest,
  type MindcoreAccessMode,
  type MindcoreAdoptRequest,
  type MindcoreAssembleMindFrameRequest,
  type MindcoreCandidate,
  type MindcoreCandidatePage,
  type MindcoreCaptureRequest,
  type MindcoreClientPort,
  type MindcoreContextPack,
  type MindcoreCreateMindRequest,
  type MindcoreDeleteRecordRequest,
  type MindcoreDeleteRecordResult,
  type MindcoreErrorCode,
  type MindcoreFrameCompletenessFlags,
  type MindcoreFrameProcedure,
  type MindcoreFrameRetrievalReadiness,
  type MindcoreFrameRule,
  type MindcoreFrameTokenMeter,
  type MindcoreGrant,
  type MindcoreHandlePort,
  type MindcoreIngestStatus,
  type MindcoreIngestStep,
  type MindcoreIssueGrantRequest,
  type MindcoreKnowledgeEntry,
  type MindcoreKnowledgeHistoryChain,
  type MindcoreKnowledgeHistoryNode,
  type MindcoreKnowledgePage,
  type MindcoreKnowledgeRetiredEntry,
  type MindcoreKnowledgeRetiredPage,
  type MindcoreKnowledgeRetireResult,
  type MindcoreListCandidatesRequest,
  type MindcoreListProfileRecordsOptions,
  type MindcoreListRetiredKnowledgeOptions,
  type MindcoreMemoryRecord,
  type MindcoreMindFrame,
  type MindcoreMindInfo,
  type MindcoreOpenMode,
  type MindcoreProfileInput,
  type MindcoreProfileView,
  type MindcoreRecallContextRequest,
  type MindcoreResult,
  type MindcoreReviewAction,
  type MindcoreReviewRequest,
  type MindcoreRevokeKnowledgeRequest,
  type MindcoreRoleReply,
  type MindcoreRunContributions,
  type MindcoreScope,
  type MindcoreStartIngestRequest,
  type MindcoreSupersedeKnowledgeRequest,
  type MindcoreUpdateRecordRequest,
  type MindcoreUpdateRecordResult,
} from "../../../packages/hub/src/mindcore-port.ts";

/** Subset of `MindHandle` required by the bridge (allows deterministic unit-test fakes). */
export interface MindcoreNativeHandle {
  readonly mindId: string;
  readonly principalId: string;
  recallContext(input: RecallContextInput): Promise<ContextPackView>;
  recordsList(input: RecordsListInput): Promise<MemoryRecordsPageView>;
  profile?(): Promise<ProfileView | null>;
  capture(input: CaptureWriteRequest): Promise<CaptureWriteResult>;
  review(input: ReviewWriteRequest): Promise<ReviewWriteResult>;
  absorb(input: AbsorbWriteRequest): Promise<AbsorbWriteResult>;
  adopt(input: AdoptWriteRequest): Promise<AdoptWriteResult>;
  issueGrant(input: GrantIssueInput): Promise<GrantIssueResult>;
  listGrants(input?: GrantsListInput | null): Promise<GrantsListResult>;
  revokeGrant(input: GrantRevokeInput): Promise<GrantRevokeResult>;
  importDocuments(input: DocumentImportRequest): Promise<DocumentImportResult>;
  startIngest(input: StartIngestRequest): Promise<IngestStep>;
  ingestStep(runId: string): Promise<IngestStep>;
  ingestAnswer(input: IngestAnswerInput): Promise<IngestStep>;
  ingestStatus(runId: string): Promise<IngestStatusView>;
  runContributions(runId: string): Promise<RunContributions>;
  knowledgeListPage(options: KnowledgeListPageOptions): Promise<KnowledgeEntryPageView>;
  listRetiredKnowledge?(limit: number, cursor?: string | null): Promise<KnowledgeRetiredPageView>;
  knowledgeHistory?(entryId: string): Promise<KnowledgeHistoryChainView>;
  listCandidates(input: CandidatesListInput): Promise<MemoryCandidatesPageView>;
  assembleMindFrame(input: AssembleMindFrameInput): Promise<MindFrameView>;
  supersedeKnowledge(input: KnowledgeSupersedeWriteRequest): Promise<KnowledgeRetireWriteResult>;
  revokeKnowledge(input: KnowledgeRevokeWriteRequest): Promise<KnowledgeRetireWriteResult>;
  updateRecord?(input: UpdateRecordWriteRequest): Promise<UpdateRecordWriteResult>;
  deleteRecord?(input: DeleteRecordWriteRequest): Promise<DeleteRecordWriteResult>;
  close(): void;
}

/** Subset of `MindcoreClient` required by the bridge. */
export interface MindcoreNativeClient {
  accessMode(): AccessModeKind;
  tryPromoteWriter(): Promise<AccessModeKind>;
  createMind(options?: CreateMindOptions | null): Promise<MindInfo>;
  getMind(mindId: string): Promise<MindInfo>;
  listMinds(): Promise<MindInfo[]>;
  saveProfile(mindId: string, input: ProfileInput): Promise<ProfileView>;
  openMind(mindId: string): Promise<MindcoreNativeHandle>;
  openMindAs(mindId: string, principalId: string): Promise<MindcoreNativeHandle>;
  close(): Promise<void>;
}

/** Injectable native module entry point (defaults to the linked `"mindcore"` module). */
export interface MindcoreNativeBinding {
  open(options: OpenClientOptions): Promise<MindcoreNativeClient>;
  parseRefusal(error: unknown): MindcoreRefusal | null;
}

/** Injectable filesystem hook for creating `journalDir` prior to opening the store. */
export interface MindcoreBridgeIo {
  mkdir(path: string, options: { readonly recursive: boolean }): Promise<void>;
}

/** Options for opening a scoped Mindcore bridge. */
export interface MindcoreBridgeOptions {
  readonly dataDir: string;
  readonly scope: MindcoreScope;
  readonly tenant: string;
  readonly principalId: string;
  readonly mode?: MindcoreOpenMode;
  readonly adoptionRoute?: AdoptionRouteOptions | null;
  readonly maxIngestOutputBytes?: number;
  readonly native?: MindcoreNativeBinding;
  readonly io?: MindcoreBridgeIo;
}

const DEFAULT_NATIVE_BINDING: MindcoreNativeBinding = {
  open: (options) =>
    MindcoreClient.open(options) as unknown as Promise<MindcoreNativeClient>,
  parseRefusal: (error) => MindcoreClient.parseRefusal(error),
};

const DEFAULT_IO: MindcoreBridgeIo = {
  mkdir: (path, options) => mkdir(path, options),
};

/** Constant caller-facing error messages; host paths and credentials never cross this boundary. */
const ERROR_MESSAGES: Readonly<Record<MindcoreErrorCode, string>> = {
  SCOPE_DENIED: "Mindcore access outside the authorized data directory scope was denied.",
  JOURNAL_DIR_REQUIRED: "Mindcore journal directory could not be prepared.",
  READ_ONLY_SECONDARY: "Mindcore client is open in read-only secondary mode.",
  NOT_AUTHORIZED: "Mindcore operation is not authorized for this principal.",
  STORE_ALREADY_OPEN: "Mindcore store is already open or locked by another writer.",
  NOT_FOUND: "The requested Mindcore resource was not found.",
  CONFLICT: "Mindcore write conflicted with existing state or revision.",
  INVALID_INPUT: "The Mindcore request payload is invalid.",
  UNAVAILABLE: "The Mindcore operation is currently unavailable.",
  INTERNAL_ERROR: "An internal Mindcore error occurred.",
};

function fail(code: MindcoreErrorCode, message?: string): MindcoreResult<never> {
  return { ok: false, code, message: message ?? ERROR_MESSAGES[code] };
}

function readDetailReason(details: unknown): string | null {
  if (typeof details !== "object" || details === null || Array.isArray(details)) {
    return null;
  }
  const reason = (details as Record<string, unknown>).reason;
  return typeof reason === "string" ? reason.toUpperCase() : null;
}

function mapRefusalCode(refusal: MindcoreRefusal): MindcoreErrorCode {
  const reason = readDetailReason(refusal.details);
  if (reason === "READ_ONLY_SECONDARY") return "READ_ONLY_SECONDARY";
  if (reason === "STORE_ALREADY_OPEN" || reason === "STORE_WRITER_LOCKED") {
    return "STORE_ALREADY_OPEN";
  }
  if (reason === "JOURNAL_DIR_REQUIRED") return "JOURNAL_DIR_REQUIRED";
  if (
    reason === "PROFILE_ABSENT" ||
    reason === "SOURCE_PATH_INVALID" ||
    reason === "PASSAGE_INVALID" ||
    reason === "SUBJECT_SELECTION_INVALID" ||
    reason === "SUBJECT_INVALID" ||
    reason === "CANDIDATES_LIST_INVALID" ||
    reason === "CANDIDATE_ID_INVALID" ||
    reason === "NOW_INVALID" ||
    reason === "VECTOR_QUERY_INVALID"
  ) {
    return "INVALID_INPUT";
  }

  switch (refusal.code) {
    case "NOT_AUTHORIZED":
    case "GRANT_REVOKED":
    case "SPACE_FROZEN":
    case "SUBJECT_FENCED":
    case "ADOPTION_ANCHOR_IMMUTABLE":
      return "NOT_AUTHORIZED";
    case "NOT_FOUND":
    case "KNOWLEDGE_ENTRY_NOT_FOUND":
    case "RELATION_NOT_FOUND":
      return "NOT_FOUND";
    case "REVISION_CONFLICT":
    case "STORED_REVISION_STALE":
    case "IDEMPOTENCY_CONFLICT":
    case "DUPLICATE_ACTIVE_KNOWLEDGE_ENTRY":
    case "KNOWLEDGE_ENTRY_ALREADY_EXISTS":
    case "RELATION_ALREADY_EXISTS":
    case "CANDIDATE_CONSUMED":
    case "CANDIDATE_NOT_PROVISIONAL":
    case "CANDIDATE_TERMINAL_STATUS":
    case "KNOWLEDGE_ENTRY_TERMINAL_STATUS":
    case "IMPORT_CONFLICT":
      return "CONFLICT";
    case "INVALID_INPUT":
    case "INVALID_STATUS":
    case "INVALID_STATUS_TRANSITION":
    case "EMPTY_CANONICAL_NAME":
    case "MERGE_TARGET_SELF":
    case "MISSING_REQUIRED_FIELD":
    case "INVALID_PACKET_INPUT":
    case "INVALID_KNOWLEDGE_ENTRY_STATUS":
    case "INVALID_KNOWLEDGE_ENTRY_STATUS_TRANSITION":
    case "RELATION_SELF_EDGE":
    case "RELATION_MISSING_ENDPOINT":
    case "PROFILE_INCOMPLETE":
    case "CURSOR_INVALID":
      return "INVALID_INPUT";
    case "CAPABILITY_PORT_MISSING":
    case "CAPABILITY_MISSING":
    case "OUTCOME_UNCERTAIN":
      return "UNAVAILABLE";
    default:
      return "INTERNAL_ERROR";
  }
}

function translateError(
  binding: MindcoreNativeBinding,
  error: unknown,
): MindcoreResult<never> {
  const parsed = binding.parseRefusal(error);
  if (parsed === null) {
    return fail("INTERNAL_ERROR");
  }
  return fail(mapRefusalCode(parsed));
}

function extractText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (typeof obj.text === "string") return obj.text;
    if (typeof obj.content === "string") return obj.content;
    if (typeof obj.summary === "string") return obj.summary;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

function extractStatus(extensions: unknown): string | undefined {
  if (typeof extensions !== "object" || extensions === null || Array.isArray(extensions)) {
    return undefined;
  }
  const status = (extensions as Record<string, unknown>).status;
  return typeof status === "string" ? status : undefined;
}

function mapMemoryRecord(view: MemoryRecordView): MindcoreMemoryRecord {
  const status = extractStatus(view.extensions);
  return {
    recordId: view.recordId,
    subjectId: view.subjectId,
    kind: view.kind,
    revision: view.revision,
    content: extractText(view.content),
    ...(status !== undefined ? { status } : {}),
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
    provenance: view.provenance,
    ...(view.tombstone !== undefined ? { tombstone: view.tombstone } : {}),
    extensions: view.extensions,
  };
}

function mapKnowledgeEntry(view: KnowledgeEntryView): MindcoreKnowledgeEntry {
  return {
    entryId: view.entryId,
    key: view.canonicalName,
    title: view.canonicalName,
    content: extractText(view.body),
    status: view.status,
    ...(view.revision !== undefined ? { revision: view.revision } : {}),
    provenance: view.sourceAnchor ?? view.adoptionAnchor ?? undefined,
    extensions: view.extensions,
  };
}

function mapCandidate(view: MemoryCandidateView): MindcoreCandidate {
  return {
    candidateId: view.candidateId,
    spaceId: view.spaceId,
    subjectId: view.subjectId,
    status: view.status,
    revision: view.revision,
    captureScope: view.captureScope,
    classification: view.classification,
    provenance: view.provenance,
    ...(view.proposed !== undefined ? { proposed: view.proposed } : {}),
    ...(view.consumedBy !== undefined ? { consumedBy: view.consumedBy } : {}),
    ...(view.contentDigest !== undefined ? { contentDigest: view.contentDigest } : {}),
    ...(view.occurredAt !== undefined ? { occurredAt: view.occurredAt } : {}),
    ...(view.expiresAt !== undefined ? { expiresAt: view.expiresAt } : {}),
    createdAt: view.createdAt,
    extensions: view.extensions,
  };
}

function mapFrameRule(rule: FrameRuleView): MindcoreFrameRule {
  return {
    collection: rule.collection,
    entryId: rule.entryId,
    ...(rule.sectionId !== undefined ? { sectionId: rule.sectionId } : {}),
    kind: rule.kind,
    body: rule.body,
  };
}

function mapFrameProcedure(procedure: FrameProcedureView): MindcoreFrameProcedure {
  return {
    collection: procedure.collection,
    entryId: procedure.entryId,
    sectionId: procedure.sectionId,
    kind: procedure.kind,
    position: procedure.position,
    byteSize: procedure.byteSize,
    oversized: procedure.oversized,
    ...(procedure.body !== undefined ? { body: procedure.body } : {}),
    handle: {
      collection: procedure.handle.collection,
      entryId: procedure.handle.entryId,
      version: procedure.handle.version,
      sectionId: procedure.handle.sectionId,
      byteStart: procedure.handle.byteStart,
      byteEnd: procedure.handle.byteEnd,
      spanDigest: procedure.handle.spanDigest,
    },
  };
}

function mapFrameTokenMeter(meter: FrameTokenMeterView): MindcoreFrameTokenMeter {
  return {
    total: meter.total,
    minReserve: meter.minReserve,
    m0: meter.m0,
    m1Hard: meter.m1Hard,
    m1Proc: meter.m1Proc,
    m2: meter.m2,
    mDelta: meter.mDelta,
    m2Remain: meter.m2Remain,
  };
}

function mapRetrievalReadiness(readiness: {
  readonly lexical: string;
  readonly vector: string;
  readonly truncated: number;
}): MindcoreFrameRetrievalReadiness {
  return {
    lexical: readiness.lexical as MindcoreFrameRetrievalReadiness["lexical"],
    vector: readiness.vector as MindcoreFrameRetrievalReadiness["vector"],
    truncated: readiness.truncated,
  };
}

function mapFrameCompletenessFlags(
  flags: FrameCompletenessFlagsView,
): MindcoreFrameCompletenessFlags {
  return {
    ruleOverflow: flags.ruleOverflow,
    overflowHalt: flags.overflowHalt,
    overflowedRuleIds: [...flags.overflowedRuleIds],
    overflowNeededTokens: flags.overflowNeededTokens,
    overflowBudget: flags.overflowBudget,
    conflictPending: flags.conflictPending,
    conflictIds: [...flags.conflictIds],
    suppressed: [...flags.suppressed],
    unanchored: [...flags.unanchored],
    truncated: [...flags.truncated],
    tokenMeter: mapFrameTokenMeter(flags.tokenMeter),
    ...(flags.retrievalReadiness !== undefined
      ? {
          retrievalReadiness:
            flags.retrievalReadiness === null
              ? null
              : mapRetrievalReadiness(flags.retrievalReadiness),
        }
      : {}),
  };
}

function mapMindFrame(frame: MindFrameView): MindcoreMindFrame {
  return {
    m0: frame.m0,
    m1: frame.m1.map(mapFrameRule),
    m1Proc: frame.m1Proc.map(mapFrameProcedure),
    m2: [...frame.m2],
    mDelta: frame.mDelta,
    modHints: [...frame.modHints],
    completenessFlags: mapFrameCompletenessFlags(frame.completenessFlags),
    watermark: frame.watermark,
    hostExtKeys: [...frame.hostExtKeys],
    ...(frame.cognition !== undefined ? { cognition: frame.cognition } : {}),
    facts: [...frame.facts],
  };
}

function mapKnowledgeRetire(result: KnowledgeRetireWriteResult): MindcoreKnowledgeRetireResult {
  return {
    entryId: result.entryId,
    revision: result.revision,
    supersededBy: result.supersededBy ?? null,
    receipt: result.receipt,
    replayed: result.replayed,
  };
}

function mapKnowledgeRetiredEntry(
  view: {
    readonly entryId: string;
    readonly revision: number;
    readonly supersededBy?: string | null;
    readonly revokedAt?: string | null;
    readonly entry: KnowledgeEntryView;
  },
): MindcoreKnowledgeRetiredEntry {
  return {
    entryId: view.entryId,
    revision: view.revision,
    supersededBy: view.supersededBy ?? null,
    revokedAt: view.revokedAt ?? null,
    entry: mapKnowledgeEntry(view.entry),
  };
}

function mapKnowledgeHistoryNode(
  view: {
    readonly entryId: string;
    readonly revision: number;
    readonly supersededBy?: string | null;
    readonly revokedAt?: string | null;
    readonly entry: KnowledgeEntryView;
    readonly revisions: readonly number[];
  },
): MindcoreKnowledgeHistoryNode {
  return {
    entryId: view.entryId,
    revision: view.revision,
    supersededBy: view.supersededBy ?? null,
    revokedAt: view.revokedAt ?? null,
    entry: mapKnowledgeEntry(view.entry),
    revisions: [...view.revisions],
  };
}

function mapKnowledgeHistory(chain: KnowledgeHistoryChainView): MindcoreKnowledgeHistoryChain {
  return {
    entryId: chain.entryId,
    nodes: chain.nodes.map(mapKnowledgeHistoryNode),
    cycle: chain.cycle,
    truncated: chain.truncated,
  };
}

function mapProfileView(view: ProfileView): MindcoreProfileView {
  return {
    name: view.name,
    tags: [...view.tags],
    ...(view.description !== undefined ? { description: view.description } : {}),
    aliases: [...view.aliases],
    profileDigest: view.profileDigest,
    savedAt: view.savedAt,
  };
}

function mapMindInfo(view: MindInfo): MindcoreMindInfo {
  return {
    mindId: view.id,
    ...(view.displayName != null ? { label: view.displayName } : {}),
    createdAt: view.createdAt,
    metadata: {
      status: view.status,
      knowledgeCollection: view.knowledgeCollection,
      carrierEntryId: view.carrierEntryId,
      production: view.production,
    },
  };
}

function mapGrant(mindId: string, view: GrantView): MindcoreGrant {
  return {
    grantId: view.grantId,
    mindId,
    principalId: view.principalId,
    permissions: [...view.capabilities],
    createdAt: view.createdAt,
    expiresAt: view.expiresAt ?? null,
    revokedAt: view.revokedAt ?? null,
  };
}

function mapIngestStatus(view: IngestStatusView): MindcoreIngestStatus {
  return {
    runId: view.runId,
    state: view.state,
    settledDocuments: view.settledDocuments,
  };
}

function mapIngestStep(
  step: IngestStep,
  fallbackRunId: string,
  maxOutputBytes: number,
): MindcoreResult<MindcoreIngestStep> {
  if (step.kind === "needs") {
    const req = step.request;
    if (req == null) {
      return fail("INTERNAL_ERROR");
    }
    return {
      ok: true,
      value: {
        kind: "request",
        request: {
          callId: req.callId,
          ...(req.documentId != null ? { documentId: req.documentId } : {}),
          role: req.role,
          systemPrompt: req.systemPrompt,
          // Forward outputSchema verbatim for both Reviewer schema variants.
          outputSchema: req.outputSchema,
          payload: req.payload,
          reasoningBudget: "low",
          maxOutputBytes,
        },
      },
    };
  }

  const status: MindcoreIngestStatus =
    step.status != null
      ? mapIngestStatus(step.status)
      : { runId: fallbackRunId, state: "completed" };

  if (status.state === "failed") {
    return {
      ok: true,
      value: {
        kind: "failed",
        status,
        message: "Mindcore ingest run failed.",
      },
    };
  }

  return {
    ok: true,
    value: {
      kind: "completed",
      status,
    },
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const VALID_REVIEW_ACTIONS: ReadonlySet<string> = new Set<MindcoreReviewAction>([
  "promote",
  "fragment",
  "drop",
]);

function mapReviewDecision(
  request: MindcoreReviewRequest,
): MindcoreResult<Record<string, unknown>> {
  const payloadObj = isPlainRecord(request.payload) ? request.payload : {};
  if (payloadObj.decision !== undefined) {
    if (
      isPlainRecord(payloadObj.decision) &&
      typeof payloadObj.decision.action === "string" &&
      VALID_REVIEW_ACTIONS.has(payloadObj.decision.action)
    ) {
      if (
        payloadObj.decision.action === "fragment" &&
        (!Array.isArray(payloadObj.decision.fragments) ||
          payloadObj.decision.fragments.length === 0)
      ) {
        return fail(
          "INVALID_INPUT",
          "Mindcore fragment review decision requires a non-empty fragments array.",
        );
      }
      return { ok: true, value: payloadObj.decision };
    }
    return fail(
      "INVALID_INPUT",
      "Mindcore review payload.decision must specify action promote, fragment, or drop.",
    );
  }
  switch (request.decision) {
    case "promote":
    case "approve":
    case "accept":
      return { ok: true, value: { action: "promote" } };
    case "fragment":
      return fail(
        "INVALID_INPUT",
        "Mindcore fragment review decision requires payload.decision with a non-empty fragments array.",
      );
    case "drop":
    case "reject":
    case "defer":
      return { ok: true, value: { action: "drop" } };
    default:
      return fail(
        "INVALID_INPUT",
        "Mindcore review decision must map to promote, fragment, or drop.",
      );
  }
}

function measureMemoryRecordBytes(record: MindcoreMemoryRecord): number {
  return utf8ByteLength(record.content);
}

function measureKnowledgeEntryBytes(entry: MindcoreKnowledgeEntry): number {
  return utf8ByteLength(entry.title ?? entry.key ?? "") + utf8ByteLength(entry.content);
}

/**
 * Per-`mindId` async mutex queue so concurrent `review`, `absorb`, `adopt`,
 * `supersedeKnowledge`, and `revokeKnowledge` calls converge serially with zero races.
 */
class MindWriteMutex {
  private readonly tails = new Map<string, Promise<void>>();

  run<T>(mindId: string, task: () => Promise<T>): Promise<T> {
    const prior = this.tails.get(mindId) ?? Promise.resolve();
    const execution = prior.then(task, task);
    const tail = execution.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(mindId, tail);
    return execution.finally(() => {
      if (this.tails.get(mindId) === tail) {
        this.tails.delete(mindId);
      }
    });
  }
}

/**
 * Opens a scoped Mindcore client and returns the version-neutral `MindcoreClientPort`.
 * All filesystem validation, journal preparation, refusal translation, and write
 * serialization live strictly inside this adapter.
 */
export async function createMindcoreBridge(
  options: MindcoreBridgeOptions,
): Promise<MindcoreResult<MindcoreClientPort>> {
  const scopeResult = resolveMindDirectory(options.dataDir, options.scope);
  if (!scopeResult.ok) {
    return scopeResult;
  }

  const tenant = options.tenant.trim();
  const principalId = options.principalId.trim();
  if (tenant.length === 0 || principalId.length === 0) {
    return fail("INVALID_INPUT", "Mindcore tenant and principalId must be non-empty.");
  }

  const binding = options.native ?? DEFAULT_NATIVE_BINDING;
  const io = options.io ?? DEFAULT_IO;
  const maxIngestOutputBytes =
    options.maxIngestOutputBytes !== undefined && options.maxIngestOutputBytes > 0
      ? Math.floor(options.maxIngestOutputBytes)
      : DEFAULT_INGEST_MAX_OUTPUT_BYTES;

  const { mindDir, journalDir } = scopeResult.value;
  const prepareJournal = options.mode === undefined || options.mode === "read_write";

  // Spike F1 hard rule: read_write/omitted mode pre-creates journalDir; read_only keeps
  // zero-write isolation and auto omits it so shared_sqlite supports pure-SQLite review.
  if (prepareJournal) {
    try {
      await io.mkdir(journalDir, { recursive: true });
    } catch {
      return fail("JOURNAL_DIR_REQUIRED");
    }
  }

  const openOptions: OpenClientOptions = {
    authorityRoot: mindDir,
    tenant,
    principalId,
    ...(prepareJournal ? { journalDir } : {}),
    ...(options.adoptionRoute !== undefined ? { adoptionRoute: options.adoptionRoute } : {}),
    ...(options.mode !== undefined ? { mode: options.mode } : {}),
  };

  let nativeClient: MindcoreNativeClient;
  try {
    nativeClient = await binding.open(openOptions);
  } catch (error) {
    return translateError(binding, error);
  }

  const writeMutex = new MindWriteMutex();
  let keySeq = 0;
  const nextKey = (prefix: string): string => {
    keySeq += 1;
    return `${prefix}-${keySeq}`;
  };

  const wrapHandle = (nativeHandle: MindcoreNativeHandle): MindcoreHandlePort => {
    const mindId = nativeHandle.mindId;
    const handlePrincipalId = nativeHandle.principalId;

    const handle: MindcoreHandlePort = {
      mindId,
      principalId: handlePrincipalId,

      async recallContext(
        request: MindcoreRecallContextRequest,
      ): Promise<MindcoreResult<MindcoreContextPack>> {
        if (
          request.maxBytes !== undefined &&
          (!Number.isFinite(request.maxBytes) ||
            request.maxBytes <= 0 ||
            Math.floor(request.maxBytes) <= 0)
        ) {
          return fail("INVALID_INPUT", "Mindcore recallContext maxBytes must be a positive number.");
        }
        const reserveCheck = validateKnowledgeReserve(request.knowledgeReserve);
        if (!reserveCheck.ok) {
          return reserveCheck;
        }
        const knowledgeReserve = reserveCheck.value;
        const maxTokens =
          request.maxBytes !== undefined
            ? Math.floor(request.maxBytes)
            : DEFAULT_RECALL_CONTEXT_MAX_BYTES;
        const mode = request.selectionMode ?? "subject_all";
        const selection =
          mode === "selected_contexts" && request.contextIds && request.contextIds.length > 0
            ? { mode, context_ids: [...request.contextIds] }
            : { mode };

        try {
          const pack = await nativeHandle.recallContext({
            recall: {
              // Default to the Mind's profile subject, matching perspective ingest.
              subject: request.subjectId ?? profileSubjectIdFor(mindId),
              selection,
              maxItems: 100,
              maxBytes: maxTokens,
              query: request.query,
            },
            // Spike F1 hard rule: Mindcore counts maxTokens in UTF-8 bytes (1:1).
            maxTokens,
            ...(knowledgeReserve !== undefined ? { knowledgeReserve } : {}),
          });

          let records = filterAndRankSuperseded(
            pack.records.map(mapMemoryRecord),
            { includeSuperseded: request.includeSuperseded },
          );
          if (request.kinds !== undefined && request.kinds.length > 0) {
            const allowedKinds = new Set(request.kinds);
            records = records.filter((record) => record.kind !== undefined && allowedKinds.has(record.kind));
          }
          const activeRecordCount = records.length;
          let knowledge = filterAndRankSuperseded(
            pack.knowledge.map(mapKnowledgeEntry),
            { includeSuperseded: request.includeSuperseded },
          );
          let totalBytes = pack.tokensUsed;
          let truncated: boolean | undefined;

          // B5 (F3 knowledge starvation fix): verbose memory records can starve pack.knowledge to 0.
          if (
            request.includeKnowledgeFallback !== false &&
            pack.knowledge.length === 0 &&
            knowledgeReserve !== 0
          ) {
            const page = await nativeHandle.knowledgeListPage({ limit: 64 });
            const fallbackCandidates = filterAndRankSuperseded(
              page.entries.map(mapKnowledgeEntry),
              { includeSuperseded: request.includeSuperseded },
            );

            if (fallbackCandidates.length > 0) {
              const recordBytes = records.map(measureMemoryRecordBytes);
              const totalRecordBytes = recordBytes.reduce((sum, n) => sum + n, 0);
              const usedByRecords = Math.max(pack.tokensUsed, totalRecordBytes);

              const mergedKnowledge: MindcoreKnowledgeEntry[] = [];
              let knowledgeBytes = 0;

              const knowledgeShare =
                knowledgeReserve !== undefined
                  ? Math.min(maxTokens, knowledgeReserve)
                  : Math.floor(maxTokens / 2);

              // First try fitting fallback knowledge into remaining budget without trimming records.
              // When an explicit positive knowledgeReserve exceeds remaining, skip the shortcut so
              // knowledge fills up to knowledgeShare and records are trimmed to fit.
              const remaining = Math.max(0, maxTokens - usedByRecords);
              if (knowledgeReserve === undefined || remaining >= knowledgeShare) {
                for (const entry of fallbackCandidates) {
                  const entryBytes = measureKnowledgeEntryBytes(entry);
                  if (knowledgeBytes + entryBytes <= remaining) {
                    mergedKnowledge.push(entry);
                    knowledgeBytes += entryBytes;
                  }
                }
              }

              if (mergedKnowledge.length > 0) {
                knowledge = mergedKnowledge;
                totalBytes = usedByRecords + knowledgeBytes;
                if (mergedKnowledge.length < fallbackCandidates.length) truncated = true;
              } else if (records.length > 0) {
                // Memory records starved knowledge to 0: reserve up to knowledgeShare (default half
                // of maxTokens) for active knowledge so recallContext balances both slots within maxTokens.
                for (const entry of fallbackCandidates) {
                  const entryBytes = measureKnowledgeEntryBytes(entry);
                  if (knowledgeBytes + entryBytes <= knowledgeShare) {
                    mergedKnowledge.push(entry);
                    knowledgeBytes += entryBytes;
                  }
                }
                if (mergedKnowledge.length === 0 && knowledgeReserve === undefined && knowledgeShare > 0) {
                  const firstFit = fallbackCandidates.find(
                    (entry) => measureKnowledgeEntryBytes(entry) <= maxTokens,
                  );
                  if (firstFit !== undefined) {
                    mergedKnowledge.push(firstFit);
                    knowledgeBytes = measureKnowledgeEntryBytes(firstFit);
                  }
                }

                const keptRecords: MindcoreMemoryRecord[] = [];
                let keptRecordBytes = 0;
                const recordBudget = Math.max(0, maxTokens - knowledgeBytes);
                for (let i = 0; i < records.length; i += 1) {
                  const rBytes = recordBytes[i] ?? 0;
                  if (keptRecordBytes + rBytes <= recordBudget) {
                    keptRecords.push(records[i]!);
                    keptRecordBytes += rBytes;
                  }
                }

                knowledge = mergedKnowledge;
                records = keptRecords;
                totalBytes = keptRecordBytes + knowledgeBytes;
                if (
                  mergedKnowledge.length < fallbackCandidates.length ||
                  keptRecords.length < activeRecordCount
                ) {
                  truncated = true;
                }
              } else {
                for (const entry of fallbackCandidates) {
                  const entryBytes = measureKnowledgeEntryBytes(entry);
                  if (knowledgeBytes + entryBytes <= maxTokens) {
                    mergedKnowledge.push(entry);
                    knowledgeBytes += entryBytes;
                  }
                }
                knowledge = mergedKnowledge;
                totalBytes = knowledgeBytes;
                if (mergedKnowledge.length < fallbackCandidates.length) truncated = true;
              }
            }
          }

          return {
            ok: true,
            value: {
              records,
              knowledge,
              totalBytes,
              ...(truncated !== undefined ? { truncated } : {}),
            },
          };
        } catch (error) {
          return translateError(binding, error);
        }
      },

      ...(typeof nativeHandle.profile === "function"
        ? {
            async profile(): Promise<MindcoreResult<MindcoreProfileView | null>> {
              try {
                const view = await nativeHandle.profile!();
                return { ok: true, value: view === null ? null : mapProfileView(view) };
              } catch (error) {
                return translateError(binding, error);
              }
            },
          }
        : {}),

      async listProfileRecords(
        opts?: MindcoreListProfileRecordsOptions,
      ): Promise<MindcoreResult<readonly MindcoreMemoryRecord[]>> {
        try {
          // Spike F1 hard rule: query subj_${mindId} via profileSubject: true (never subjectId).
          const page = await nativeHandle.recordsList({
            profileSubject: true,
            includeTombstoned: opts?.includeSuperseded === true,
            ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
            ...(opts?.kind !== undefined ? { scope: { kind: opts.kind } } : {}),
          });

          const mapped = filterAndRankSuperseded(
            page.records.map(mapMemoryRecord),
            { includeSuperseded: opts?.includeSuperseded },
          );
          return { ok: true, value: mapped };
        } catch (error) {
          return translateError(binding, error);
        }
      },

      async listCandidates(
        request?: MindcoreListCandidatesRequest,
      ): Promise<MindcoreResult<MindcoreCandidatePage>> {
        const input: CandidatesListInput = {};
        if (request?.subjectId !== undefined) {
          input.subjectId = request.subjectId;
        }
        if (request?.profileSubject !== undefined) {
          input.profileSubject = request.profileSubject;
        }
        if (request?.subjectId === undefined && request?.profileSubject === undefined) {
          input.subjectId = profileSubjectIdFor(mindId);
        }
        if (request?.status !== undefined) input.status = request.status;
        if (request?.limit !== undefined) input.limit = request.limit;
        if (request?.cursor !== undefined) input.cursor = request.cursor;
        try {
          const page = await nativeHandle.listCandidates(input);
          return {
            ok: true,
            value: {
              candidates: page.candidates.map(mapCandidate),
              ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
            },
          };
        } catch (error) {
          return translateError(binding, error);
        }
      },

      async assembleMindFrame(
        request: MindcoreAssembleMindFrameRequest,
      ): Promise<MindcoreResult<MindcoreMindFrame>> {
        try {
          const frame = await nativeHandle.assembleMindFrame({
            recall: {
              subject: request.recall.subject,
              selection: request.recall.selection,
              maxItems: request.recall.maxItems,
              ...(request.recall.maxBytes !== undefined ? { maxBytes: request.recall.maxBytes } : {}),
              ...(request.recall.query !== undefined ? { query: request.recall.query } : {}),
              ...(request.recall.cursor !== undefined ? { cursor: request.recall.cursor } : {}),
            },
            counterpartyId: request.counterpartyId,
            sceneCtx: request.sceneCtx,
            retrieval: {
              text: request.retrieval.text,
              ...(request.retrieval.query !== undefined
                ? { query: request.retrieval.query as AssembleMindFrameInput["retrieval"]["query"] }
                : {}),
              k: request.retrieval.k,
              perDocumentCap: request.retrieval.perDocumentCap,
            },
            budget: request.budget,
            ...(request.minReserve !== undefined ? { minReserve: request.minReserve } : {}),
            now: request.now,
            ...(request.hostExt !== undefined ? { hostExt: request.hostExt } : {}),
            ...(request.watermark !== undefined ? { watermark: request.watermark } : {}),
          });
          return { ok: true, value: mapMindFrame(frame) };
        } catch (error) {
          return translateError(binding, error);
        }
      },

      async capture(request: MindcoreCaptureRequest): Promise<MindcoreResult<unknown>> {
        const extResult =
          request.sourceAnchor !== undefined
            ? buildCaptureExtensions(request.sourceAnchor, request.extensions)
            : validateMindcoreExtensions(request.extensions);
        if (!extResult.ok) {
          return extResult;
        }
        try {
          const result = await nativeHandle.capture({
            idempotencyKey: request.idempotencyKey ?? nextKey("capture"),
            subject: request.subjectId ?? profileSubjectIdFor(mindId),
            text: request.content,
            ...(request.kind !== undefined ? { kindHint: request.kind } : {}),
            ...(extResult.value !== undefined ? { extensions: extResult.value } : {}),
          });
          return { ok: true, value: result };
        } catch (error) {
          return translateError(binding, error);
        }
      },

      async review(request: MindcoreReviewRequest): Promise<MindcoreResult<unknown>> {
        return writeMutex.run(mindId, async () => {
          const payloadObj = isPlainRecord(request.payload) ? request.payload : {};
          const idempotencyKey =
            typeof payloadObj.idempotencyKey === "string" && payloadObj.idempotencyKey.length > 0
              ? payloadObj.idempotencyKey
              : nextKey("review");
          const decisionResult = mapReviewDecision(request);
          if (!decisionResult.ok) {
            return decisionResult;
          }
          try {
            const result = await nativeHandle.review({
              idempotencyKey,
              candidateId: request.candidateId,
              decision: decisionResult.value,
            });
            return { ok: true, value: result };
          } catch (error) {
            return translateError(binding, error);
          }
        });
      },

      async absorb(request?: MindcoreAbsorbRequest): Promise<MindcoreResult<unknown>> {
        return writeMutex.run(mindId, async () => {
          const payloadObj = isPlainRecord(request?.payload) ? request.payload : {};
          const idempotencyKey =
            typeof payloadObj.idempotencyKey === "string" && payloadObj.idempotencyKey.length > 0
              ? payloadObj.idempotencyKey
              : nextKey("absorb");
          const subject =
            typeof payloadObj.subject === "string" && payloadObj.subject.length > 0
              ? payloadObj.subject
              : profileSubjectIdFor(mindId);
          const text = typeof payloadObj.text === "string" ? payloadObj.text : "";
          const rawExtensions = request?.extensions ?? payloadObj.extensions;
          const extResult =
            request?.sourceAnchor !== undefined
              ? buildCaptureExtensions(request.sourceAnchor, rawExtensions)
              : validateMindcoreExtensions(rawExtensions);
          if (!extResult.ok) {
            return extResult;
          }
          try {
            const result = await nativeHandle.absorb({
              idempotencyKey,
              subject,
              text,
              ...(typeof payloadObj.context === "string" ? { context: payloadObj.context } : {}),
              ...(typeof payloadObj.kindHint === "string" ? { kindHint: payloadObj.kindHint } : {}),
              ...(extResult.value !== undefined ? { extensions: extResult.value } : {}),
            });
            return { ok: true, value: result };
          } catch (error) {
            return translateError(binding, error);
          }
        });
      },

      async adopt(request: MindcoreAdoptRequest): Promise<MindcoreResult<unknown>> {
        return writeMutex.run(mindId, async () => {
          const payloadObj = isPlainRecord(request.payload) ? request.payload : {};
          const idempotencyKey =
            typeof payloadObj.idempotencyKey === "string" && payloadObj.idempotencyKey.length > 0
              ? payloadObj.idempotencyKey
              : nextKey("adopt");
          const sourceScopeId =
            typeof payloadObj.sourceScopeId === "string" && payloadObj.sourceScopeId.length > 0
              ? payloadObj.sourceScopeId
              : options.adoptionRoute?.scopeId ?? request.sourceMindId;
          const sourceEntryId = request.entryId ?? request.recordId ?? "";
          const sourceRevision =
            typeof payloadObj.sourceRevision === "number" && Number.isFinite(payloadObj.sourceRevision)
              ? payloadObj.sourceRevision
              : 1;
          try {
            const result = await nativeHandle.adopt({
              idempotencyKey,
              sourceScopeId,
              sourceEntryId,
              sourceRevision,
              ...(typeof payloadObj.destinationEntryId === "string"
                ? { destinationEntryId: payloadObj.destinationEntryId }
                : {}),
            });
            return { ok: true, value: result };
          } catch (error) {
            return translateError(binding, error);
          }
        });
      },

      async updateRecord(
        request: MindcoreUpdateRecordRequest,
      ): Promise<MindcoreResult<MindcoreUpdateRecordResult>> {
        return writeMutex.run(mindId, async () => {
          if (typeof request.recordId !== "string" || request.recordId.trim().length === 0) {
            return fail("INVALID_INPUT", "Mindcore updateRecord recordId must be non-empty.");
          }
          if (
            typeof request.expectedRevision !== "number" ||
            !Number.isSafeInteger(request.expectedRevision) ||
            request.expectedRevision < 0
          ) {
            return fail(
              "INVALID_INPUT",
              "Mindcore updateRecord expectedRevision must be a safe integer >= 0.",
            );
          }
          if (request.content === undefined) {
            return fail("INVALID_INPUT", "Mindcore updateRecord content is required.");
          }
          if (typeof nativeHandle.updateRecord !== "function") {
            return fail("UNAVAILABLE", "Mindcore updateRecord is not available.");
          }
          const idempotencyKey =
            typeof request.idempotencyKey === "string" && request.idempotencyKey.length > 0
              ? request.idempotencyKey
              : nextKey("update");
          try {
            const result = await nativeHandle.updateRecord({
              idempotencyKey,
              recordId: request.recordId,
              expectedRevision: request.expectedRevision,
              content: request.content,
            });
            return {
              ok: true,
              value: {
                recordId: result.recordId,
                revision: result.revision,
                receipt: result.receipt,
              },
            };
          } catch (error) {
            return translateError(binding, error);
          }
        });
      },

      async deleteRecord(
        request: MindcoreDeleteRecordRequest,
      ): Promise<MindcoreResult<MindcoreDeleteRecordResult>> {
        return writeMutex.run(mindId, async () => {
          if (typeof request.recordId !== "string" || request.recordId.trim().length === 0) {
            return fail("INVALID_INPUT", "Mindcore deleteRecord recordId must be non-empty.");
          }
          if (
            typeof request.expectedRevision !== "number" ||
            !Number.isSafeInteger(request.expectedRevision) ||
            request.expectedRevision < 0
          ) {
            return fail(
              "INVALID_INPUT",
              "Mindcore deleteRecord expectedRevision must be a safe integer >= 0.",
            );
          }
          if (
            request.reason !== undefined &&
            request.reason !== null &&
            typeof request.reason !== "string"
          ) {
            return fail("INVALID_INPUT", "Mindcore deleteRecord reason must be a string.");
          }
          if (typeof nativeHandle.deleteRecord !== "function") {
            return fail("UNAVAILABLE", "Mindcore deleteRecord is not available.");
          }
          const idempotencyKey =
            typeof request.idempotencyKey === "string" && request.idempotencyKey.length > 0
              ? request.idempotencyKey
              : nextKey("delete");
          try {
            const result = await nativeHandle.deleteRecord({
              idempotencyKey,
              recordId: request.recordId,
              expectedRevision: request.expectedRevision,
              ...(request.reason !== undefined ? { reason: request.reason } : {}),
            });
            return {
              ok: true,
              value: {
                recordId: result.recordId,
                tombstoned: result.tombstoned,
                receipt: result.receipt,
              },
            };
          } catch (error) {
            return translateError(binding, error);
          }
        });
      },

      async supersedeKnowledge(
        request: MindcoreSupersedeKnowledgeRequest,
      ): Promise<MindcoreResult<MindcoreKnowledgeRetireResult>> {
        return writeMutex.run(mindId, async () => {
          if (typeof request.entryId !== "string" || request.entryId.trim().length === 0) {
            return fail("INVALID_INPUT", "Mindcore supersedeKnowledge entryId must be non-empty.");
          }
          if (
            typeof request.supersedingEntryId !== "string" ||
            request.supersedingEntryId.trim().length === 0
          ) {
            return fail(
              "INVALID_INPUT",
              "Mindcore supersedeKnowledge supersedingEntryId must be non-empty.",
            );
          }
          if (
            typeof request.expectedBaseRevision !== "number" ||
            !Number.isSafeInteger(request.expectedBaseRevision) ||
            request.expectedBaseRevision < 0
          ) {
            return fail(
              "INVALID_INPUT",
              "Mindcore supersedeKnowledge expectedBaseRevision must be a safe integer >= 0.",
            );
          }
          const idempotencyKey =
            typeof request.idempotencyKey === "string" && request.idempotencyKey.length > 0
              ? request.idempotencyKey
              : nextKey("supersede");
          try {
            const result = await nativeHandle.supersedeKnowledge({
              idempotencyKey,
              entryId: request.entryId,
              expectedBaseRevision: request.expectedBaseRevision,
              supersedingEntryId: request.supersedingEntryId,
            });
            return { ok: true, value: mapKnowledgeRetire(result) };
          } catch (error) {
            return translateError(binding, error);
          }
        });
      },

      async revokeKnowledge(
        request: MindcoreRevokeKnowledgeRequest,
      ): Promise<MindcoreResult<MindcoreKnowledgeRetireResult>> {
        return writeMutex.run(mindId, async () => {
          if (typeof request.entryId !== "string" || request.entryId.trim().length === 0) {
            return fail("INVALID_INPUT", "Mindcore revokeKnowledge entryId must be non-empty.");
          }
          if (
            request.expectedBaseRevision !== undefined &&
            request.expectedBaseRevision !== null &&
            (typeof request.expectedBaseRevision !== "number" ||
              !Number.isSafeInteger(request.expectedBaseRevision) ||
              request.expectedBaseRevision < 0)
          ) {
            return fail(
              "INVALID_INPUT",
              "Mindcore revokeKnowledge expectedBaseRevision must be a safe integer >= 0.",
            );
          }
          const idempotencyKey =
            typeof request.idempotencyKey === "string" && request.idempotencyKey.length > 0
              ? request.idempotencyKey
              : nextKey("revoke");
          try {
            const result = await nativeHandle.revokeKnowledge({
              idempotencyKey,
              entryId: request.entryId,
              ...(request.expectedBaseRevision !== undefined
                ? { expectedBaseRevision: request.expectedBaseRevision }
                : {}),
            });
            return { ok: true, value: mapKnowledgeRetire(result) };
          } catch (error) {
            return translateError(binding, error);
          }
        });
      },

      async issueGrant(
        request: MindcoreIssueGrantRequest,
      ): Promise<MindcoreResult<MindcoreGrant>> {
        try {
          const result = await nativeHandle.issueGrant({
            principalId: request.principalId,
            capabilities: [...request.permissions],
            ...(request.expiresAt !== undefined ? { expiresAt: request.expiresAt } : {}),
            idempotencyKey: nextKey("grant-issue"),
          });
          return {
            ok: true,
            value: {
              grantId: result.grantId,
              mindId,
              principalId: request.principalId,
              permissions: [...request.permissions],
              expiresAt: request.expiresAt ?? null,
              revokedAt: null,
            },
          };
        } catch (error) {
          return translateError(binding, error);
        }
      },

      async listGrants(): Promise<MindcoreResult<readonly MindcoreGrant[]>> {
        try {
          const page = await nativeHandle.listGrants();
          return {
            ok: true,
            value: page.grants.map((grant) => mapGrant(mindId, grant)),
          };
        } catch (error) {
          return translateError(binding, error);
        }
      },

      async revokeGrant(grantId: string): Promise<MindcoreResult<void>> {
        try {
          const page = await nativeHandle.listGrants();
          const existing = page.grants.find((grant) => grant.grantId === grantId);
          if (!existing) {
            return fail("NOT_FOUND");
          }
          await nativeHandle.revokeGrant({
            grantId,
            expectedRevision: existing.revision,
            idempotencyKey: nextKey("grant-revoke"),
          });
          return { ok: true, value: undefined };
        } catch (error) {
          return translateError(binding, error);
        }
      },

      async startIngest(
        request: MindcoreStartIngestRequest,
      ): Promise<MindcoreResult<MindcoreIngestStatus>> {
        const runId = request.runId ?? nextKey("ingest");
        try {
          const meta = isPlainRecord(request.metadata) ? request.metadata : {};
          let step: IngestStep;
          if (meta.import !== undefined) {
            step = await nativeHandle.startIngest({
              runId,
              import: meta.import as DocumentImportResult,
              ...(request.title !== undefined ? { sourceNote: request.title } : {}),
            });
          } else if (Array.isArray(meta.sources)) {
            step = await nativeHandle.startIngest({
              runId,
              sources: meta.sources as StartIngestRequest["sources"],
              ...(request.title !== undefined ? { sourceNote: request.title } : {}),
            });
          } else {
            const imported = await nativeHandle.importDocuments({
              batchId: nextKey("import"),
              documents: [
                {
                  bytes: request.content,
                  ...(request.source !== undefined ? { path: request.source } : {}),
                },
              ],
            });
            step = await nativeHandle.startIngest({
              runId,
              import: imported,
              ...(request.title !== undefined ? { sourceNote: request.title } : {}),
            });
          }

          if (step.status != null) {
            return { ok: true, value: mapIngestStatus(step.status) };
          }
          return { ok: true, value: { runId, state: "running" } };
        } catch (error) {
          return translateError(binding, error);
        }
      },

      async ingestStep(runId: string): Promise<MindcoreResult<MindcoreIngestStep>> {
        try {
          const step = await nativeHandle.ingestStep(runId);
          return mapIngestStep(step, runId, maxIngestOutputBytes);
        } catch (error) {
          return translateError(binding, error);
        }
      },

      async ingestAnswer(
        runId: string,
        reply: MindcoreRoleReply,
      ): Promise<MindcoreResult<MindcoreIngestStatus>> {
        try {
          const next = await nativeHandle.ingestAnswer({
            runId,
            callId: reply.callId,
            reply: {
              kind: "output",
              value: reply.output,
            },
          });
          if (next.status != null) {
            return { ok: true, value: mapIngestStatus(next.status) };
          }
          return { ok: true, value: { runId, state: "running" } };
        } catch (error) {
          return translateError(binding, error);
        }
      },

      async ingestStatus(runId: string): Promise<MindcoreResult<MindcoreIngestStatus>> {
        try {
          const status = await nativeHandle.ingestStatus(runId);
          return { ok: true, value: mapIngestStatus(status) };
        } catch (error) {
          return translateError(binding, error);
        }
      },

      async runContributions(runId: string): Promise<MindcoreResult<MindcoreRunContributions>> {
        if (typeof runId !== "string" || runId.trim().length === 0) {
          return fail("INVALID_INPUT", "Mindcore runId must be non-empty.");
        }
        try {
          const view = await nativeHandle.runContributions(runId);
          return {
            ok: true,
            value: {
              runId: view.runId,
              memoryRecordIds: [...view.memoryRecordIds],
              knowledgeEntryIds: [...view.knowledgeEntryIds],
              cognitionAppendSeqs: [...view.cognitionAppendSeqs],
              revisedCognitionAppendSeqs: [...view.revisedCognitionAppendSeqs],
            },
          };
        } catch (error) {
          return translateError(binding, error);
        }
      },

      async knowledgeListPage(opts?: {
        readonly limit?: number;
        readonly cursor?: string | null;
      }): Promise<MindcoreResult<MindcoreKnowledgePage>> {
        const limit = opts?.limit ?? 64;
        if (!Number.isInteger(limit) || limit < 1 || limit > 512) {
          return fail(
            "INVALID_INPUT",
            "Mindcore knowledgeListPage limit must be an integer between 1 and 512.",
          );
        }
        try {
          const page = await nativeHandle.knowledgeListPage({
            limit,
            ...(opts?.cursor !== undefined ? { cursor: opts.cursor } : {}),
          });
          return {
            ok: true,
            value: {
              entries: filterAndRankSuperseded(page.entries.map(mapKnowledgeEntry)),
              nextCursor: page.nextCursor ?? null,
            },
          };
        } catch (error) {
          return translateError(binding, error);
        }
      },

      async listRetiredKnowledge(
        opts?: MindcoreListRetiredKnowledgeOptions,
      ): Promise<MindcoreResult<MindcoreKnowledgeRetiredPage>> {
        const limit = opts?.limit ?? 64;
        if (!Number.isInteger(limit) || limit < 1 || limit > 512) {
          return fail(
            "INVALID_INPUT",
            "Mindcore listRetiredKnowledge limit must be an integer between 1 and 512.",
          );
        }
        if (typeof nativeHandle.listRetiredKnowledge !== "function") {
          return fail("UNAVAILABLE", "Mindcore listRetiredKnowledge is not available.");
        }
        try {
          const page =
            opts?.cursor !== undefined
              ? await nativeHandle.listRetiredKnowledge(limit, opts.cursor)
              : await nativeHandle.listRetiredKnowledge(limit);
          return {
            ok: true,
            value: {
              entries: page.entries.map(mapKnowledgeRetiredEntry),
              nextCursor: page.nextCursor ?? null,
            },
          };
        } catch (error) {
          return translateError(binding, error);
        }
      },

      async knowledgeHistory(
        entryId: string,
      ): Promise<MindcoreResult<MindcoreKnowledgeHistoryChain>> {
        if (typeof entryId !== "string" || entryId.trim().length === 0) {
          return fail("INVALID_INPUT", "Mindcore knowledgeHistory entryId must be non-empty.");
        }
        if (typeof nativeHandle.knowledgeHistory !== "function") {
          return fail("UNAVAILABLE", "Mindcore knowledgeHistory is not available.");
        }
        try {
          const chain = await nativeHandle.knowledgeHistory(entryId);
          return { ok: true, value: mapKnowledgeHistory(chain) };
        } catch (error) {
          return translateError(binding, error);
        }
      },

      async close(): Promise<MindcoreResult<void>> {
        try {
          nativeHandle.close();
          return { ok: true, value: undefined };
        } catch (error) {
          return translateError(binding, error);
        }
      },
    };

    return handle;
  };

  const client: MindcoreClientPort = {
    accessMode(): MindcoreAccessMode {
      return nativeClient.accessMode();
    },

    async tryPromoteWriter(): Promise<MindcoreResult<MindcoreAccessMode>> {
      try {
        return { ok: true, value: await nativeClient.tryPromoteWriter() };
      } catch (error) {
        return translateError(binding, error);
      }
    },

    async createMind(
      request: MindcoreCreateMindRequest,
    ): Promise<MindcoreResult<MindcoreMindInfo>> {
      try {
        const info = await nativeClient.createMind({
          mindId: request.mindId,
          ...(request.label !== undefined ? { displayName: request.label } : {}),
        });
        return { ok: true, value: mapMindInfo(info) };
      } catch (error) {
        return translateError(binding, error);
      }
    },

    async getMind(mindId: string): Promise<MindcoreResult<MindcoreMindInfo | null>> {
      try {
        const info = await nativeClient.getMind(mindId);
        return { ok: true, value: mapMindInfo(info) };
      } catch (error) {
        const translated = translateError(binding, error);
        if (!translated.ok && translated.code === "NOT_FOUND") {
          return { ok: true, value: null };
        }
        return translated;
      }
    },

    async listMinds(): Promise<MindcoreResult<readonly MindcoreMindInfo[]>> {
      try {
        const rows = await nativeClient.listMinds();
        return { ok: true, value: rows.map(mapMindInfo) };
      } catch (error) {
        return translateError(binding, error);
      }
    },

    async saveProfile(
      mindId: string,
      input: MindcoreProfileInput,
    ): Promise<MindcoreResult<MindcoreProfileView>> {
      const trimmedName = typeof input.name === "string" ? input.name.trim() : "";
      if (trimmedName.length === 0) {
        return fail("INVALID_INPUT", "Mindcore profile name must be non-empty.");
      }
      try {
        const view = await nativeClient.saveProfile(mindId, {
          name: trimmedName,
          tags: [...input.tags],
          ...(input.description !== undefined ? { description: input.description } : {}),
          aliases: [...input.aliases],
        });
        return { ok: true, value: mapProfileView(view) };
      } catch (error) {
        return translateError(binding, error);
      }
    },

    async openMind(mindId: string): Promise<MindcoreResult<MindcoreHandlePort>> {
      try {
        return { ok: true, value: wrapHandle(await nativeClient.openMind(mindId)) };
      } catch (error) {
        return translateError(binding, error);
      }
    },

    async openMindAs(
      mindId: string,
      asPrincipalId: string,
    ): Promise<MindcoreResult<MindcoreHandlePort>> {
      try {
        return {
          ok: true,
          value: wrapHandle(await nativeClient.openMindAs(mindId, asPrincipalId)),
        };
      } catch (error) {
        return translateError(binding, error);
      }
    },

    async close(): Promise<MindcoreResult<void>> {
      try {
        await nativeClient.close();
        return { ok: true, value: undefined };
      } catch (error) {
        return translateError(binding, error);
      }
    },
  };

  return { ok: true, value: client };
}

/**
 * Opens a `read_write` bridge for one transient write, invokes `fn`, and closes it
 * in `finally` so no caller can cache an exclusive writer client/handle.
 */
export async function borrowMindcoreWrite<T>(
  options: Omit<MindcoreBridgeOptions, "mode">,
  fn: (client: MindcoreClientPort) => Promise<T>,
): Promise<MindcoreResult<T>> {
  const opened = await createMindcoreBridge({ ...options, mode: "read_write" });
  if (!opened.ok) return opened;
  const client = opened.value;
  try {
    return { ok: true, value: await fn(client) };
  } catch {
    return fail("INTERNAL_ERROR");
  } finally {
    await client.close();
  }
}
