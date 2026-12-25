/**
 * The single thin adapter binding the Hub's version-neutral `MindcoreClientPort`
 * to the linked `"mindcore"` Native Shell module (`mindcore-nshm-shim`).
 *
 * This is the ONLY file in the repository permitted to import from `"mindcore"`.
 * Enforces all Spike F1/F3 hard rules:
 * - validates `dataDir` + `scope` strictly via `resolveMindDirectory`,
 * - pre-creates `journalDir` and passes it to `MindcoreClient.open`,
 * - forwards `mode` (`read_write` / `read_only` / `auto`) verbatim,
 * - queries profile records with `profileSubject: true` (`subj_${mindId}`),
 * - maps `recallContext.maxBytes` directly to `maxTokens` (UTF-8 bytes) and
 *   filters/ranks superseded entries on both `records` and `knowledge`,
 * - serializes `review`, `absorb`, and `adopt` writes per `mindId` via an async mutex,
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
  CaptureWriteRequest,
  CaptureWriteResult,
  ContextPackView,
  CreateMindOptions,
  DocumentImportRequest,
  DocumentImportResult,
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
  KnowledgeEntryView,
  MemoryRecordView,
  MemoryRecordsPageView,
  MindcoreRefusal,
  MindInfo,
  OpenClientOptions,
  RecallContextInput,
  RecordsListInput,
  ReviewWriteRequest,
  ReviewWriteResult,
  StartIngestRequest,
} from "mindcore";
import {
  DEFAULT_INGEST_MAX_OUTPUT_BYTES,
  filterAndRankSuperseded,
  profileSubjectIdFor,
  resolveMindDirectory,
  type MindcoreAbsorbRequest,
  type MindcoreAccessMode,
  type MindcoreAdoptRequest,
  type MindcoreCaptureRequest,
  type MindcoreClientPort,
  type MindcoreContextPack,
  type MindcoreCreateMindRequest,
  type MindcoreErrorCode,
  type MindcoreGrant,
  type MindcoreHandlePort,
  type MindcoreIngestStatus,
  type MindcoreIngestStep,
  type MindcoreIssueGrantRequest,
  type MindcoreKnowledgeEntry,
  type MindcoreListProfileRecordsOptions,
  type MindcoreMemoryRecord,
  type MindcoreMindInfo,
  type MindcoreOpenMode,
  type MindcoreRecallContextRequest,
  type MindcoreResult,
  type MindcoreReviewRequest,
  type MindcoreRoleReply,
  type MindcoreScope,
  type MindcoreStartIngestRequest,
} from "../../../packages/hub/src/mindcore-port.ts";

/** Subset of `MindHandle` required by the bridge (allows deterministic unit-test fakes). */
export interface MindcoreNativeHandle {
  readonly mindId: string;
  readonly principalId: string;
  recallContext(input: RecallContextInput): Promise<ContextPackView>;
  recordsList(input: RecordsListInput): Promise<MemoryRecordsPageView>;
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
  close(): void;
}

/** Subset of `MindcoreClient` required by the bridge. */
export interface MindcoreNativeClient {
  accessMode(): AccessModeKind;
  tryPromoteWriter(): Promise<AccessModeKind>;
  createMind(options?: CreateMindOptions | null): Promise<MindInfo>;
  getMind(mindId: string): Promise<MindInfo>;
  listMinds(): Promise<MindInfo[]>;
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
  if (reason === "PROFILE_ABSENT" || reason === "SOURCE_PATH_INVALID" || reason === "PASSAGE_INVALID") {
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
    provenance: view.sourceAnchor ?? view.adoptionAnchor ?? undefined,
    extensions: view.extensions,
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

/**
 * Per-`mindId` async mutex queue so concurrent `review`, `absorb`, and `adopt`
 * calls converge serially with zero races.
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

  // Spike F1 hard rule: host must create journalDir before opening the client.
  try {
    await io.mkdir(journalDir, { recursive: true });
  } catch {
    return fail("JOURNAL_DIR_REQUIRED");
  }

  const openOptions: OpenClientOptions = {
    authorityRoot: mindDir,
    tenant,
    principalId,
    journalDir,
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
          !Number.isFinite(request.maxBytes) ||
          request.maxBytes <= 0 ||
          Math.floor(request.maxBytes) <= 0
        ) {
          return fail("INVALID_INPUT", "Mindcore recallContext maxBytes must be a positive number.");
        }
        const maxTokens = Math.floor(request.maxBytes);
        const selection =
          request.kinds !== undefined && request.kinds.length > 0
            ? { kinds: [...request.kinds] }
            : {};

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
          });

          const records = filterAndRankSuperseded(
            pack.records.map(mapMemoryRecord),
            { includeSuperseded: request.includeSuperseded },
          );
          const knowledge = filterAndRankSuperseded(
            pack.knowledge.map(mapKnowledgeEntry),
            { includeSuperseded: request.includeSuperseded },
          );

          return {
            ok: true,
            value: {
              records,
              knowledge,
              totalBytes: pack.tokensUsed,
            },
          };
        } catch (error) {
          return translateError(binding, error);
        }
      },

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

      async capture(request: MindcoreCaptureRequest): Promise<MindcoreResult<unknown>> {
        try {
          const result = await nativeHandle.capture({
            idempotencyKey: request.idempotencyKey ?? nextKey("capture"),
            subject: request.subjectId ?? profileSubjectIdFor(mindId),
            text: request.content,
            ...(request.kind !== undefined ? { kindHint: request.kind } : {}),
            ...(request.extensions !== undefined ? { extensions: request.extensions } : {}),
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
          const decision =
            payloadObj.decision !== undefined
              ? payloadObj.decision
              : {
                  outcome: request.decision,
                  ...(request.reason !== undefined ? { reason: request.reason } : {}),
                  ...(request.supersedesId !== undefined
                    ? { supersedesId: request.supersedesId }
                    : {}),
                };
          try {
            const result = await nativeHandle.review({
              idempotencyKey,
              candidateId: request.candidateId,
              decision,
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
          try {
            const result = await nativeHandle.absorb({
              idempotencyKey,
              subject,
              text,
              ...(typeof payloadObj.context === "string" ? { context: payloadObj.context } : {}),
              ...(typeof payloadObj.kindHint === "string" ? { kindHint: payloadObj.kindHint } : {}),
              ...(payloadObj.extensions !== undefined ? { extensions: payloadObj.extensions } : {}),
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
