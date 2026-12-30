/**
 * Stable, version-neutral port between the Hub and the embedded Mindcore runtime.
 *
 * This module has zero imports from `"mindcore"` or any Node built-in so swapping the
 * `mindcore-nshm@0.6.2` (crates.io stable) binding
 * for a future multi-process upstream release only requires changing
 * `apps/desktop/src/mindcore-bridge.ts`.
 */

/** Closed error vocabulary surfaced across the Mindcore port boundary. */
export const MINDCORE_ERROR_CODES = [
  "SCOPE_DENIED",
  "JOURNAL_DIR_REQUIRED",
  "READ_ONLY_SECONDARY",
  "NOT_AUTHORIZED",
  "STORE_ALREADY_OPEN",
  "NOT_FOUND",
  "CONFLICT",
  "INVALID_INPUT",
  "UNAVAILABLE",
  "INTERNAL_ERROR",
] as const;

export type MindcoreErrorCode = (typeof MINDCORE_ERROR_CODES)[number];

/** Result union returned by every port operation and validation helper. */
export type MindcoreResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: MindcoreErrorCode; readonly message: string };

/** Permitted store roots under the application's `${dataDir}`. */
export type MindcoreScope =
  | { readonly kind: "hub" }
  | { readonly kind: "factory"; readonly factoryId: string };

/** Requested open mode for a Mindcore client instance. */
export type MindcoreOpenMode = "read_write" | "read_only" | "auto";

/** Effective access mode granted to an opened Mindcore client instance. */
export type MindcoreAccessMode = "read_write" | "shared_sqlite" | "read_only";

/**
 * Resolved on-disk directory layout for a validated Mindcore scope.
 * `journalDir` is the derived journal location; callers pass it to Mindcore only for
 * journal-enabled opens (`read_write`/omitted mode) and omit it for `read_only`/`auto`.
 */
export interface MindcoreDirectoryLayout {
  readonly mindDir: string;
  readonly journalDir: string;
}

/** Record shape accepted by `isSupersededRecord` and `filterAndRankSuperseded`. */
export interface MindcoreSupersedable {
  readonly status?: string;
  readonly tombstone?: unknown;
  readonly extensions?: unknown;
  readonly supersededBy?: unknown;
  readonly superseded_by?: unknown;
}

/** A single persisted memory record returned by Mindcore. */
export interface MindcoreMemoryRecord extends MindcoreSupersedable {
  readonly recordId: string;
  readonly subjectId?: string;
  readonly kind?: string;
  readonly revision?: number;
  readonly content: string;
  readonly summary?: string;
  readonly status?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly provenance?: unknown;
  readonly tombstone?: unknown;
  readonly extensions?: unknown;
}

/** A single knowledge entry returned by Mindcore. */
export interface MindcoreKnowledgeEntry extends MindcoreSupersedable {
  readonly entryId: string;
  readonly key?: string;
  readonly title?: string;
  readonly content: string;
  readonly status?: string;
  readonly revision?: number | null;
  readonly updatedAt?: string;
  readonly provenance?: unknown;
  readonly tombstone?: unknown;
  readonly extensions?: unknown;
}

/** Context pack assembled by `recallContext`. */
export interface MindcoreContextPack {
  readonly records: readonly MindcoreMemoryRecord[];
  readonly knowledge: readonly MindcoreKnowledgeEntry[];
  readonly cognition?: readonly unknown[];
  readonly totalBytes?: number;
  readonly truncated?: boolean;
}

/** Default `recallContext` budget in UTF-8 bytes (raised from 8 KiB to avoid starving knowledge). */
export const DEFAULT_RECALL_CONTEXT_MAX_BYTES = 16_384;

/** Wire selection modes accepted by `mindcore-nshm` `recallContext`. */
export type MindcoreSelectionMode = "subject_all" | "shared_only" | "selected_contexts";

/** Wire review actions accepted by `mindcore-nshm` `review`. */
export type MindcoreReviewAction = "promote" | "fragment" | "drop";

/** Caller-facing review decisions accepted by `MindcoreHandlePort.review`. */
export type MindcoreReviewDecision =
  | "promote"
  | "fragment"
  | "drop"
  | "approve"
  | "accept"
  | "reject"
  | "defer";

/** Source anchor metadata placed under nested `extensions.mindcore.{source_id, quote_span}`. */
export interface MindcoreSourceAnchor {
  readonly sourceId: string;
  readonly start: number;
  readonly end: number;
}

/** Input for saving a Mind's profile definition (`saveProfile`). */
export interface MindcoreProfileInput {
  readonly name: string;
  readonly tags: readonly string[];
  readonly description?: string | null;
  readonly aliases: readonly string[];
}

/** Saved Mind profile definition returned by `saveProfile`. */
export interface MindcoreProfileView {
  readonly name: string;
  readonly tags: readonly string[];
  readonly description?: string | null;
  readonly aliases: readonly string[];
  readonly profileDigest: string;
  readonly savedAt: string;
}

/** Settled artifact ids contributed by a single ingest run. */
export interface MindcoreRunContributions {
  readonly runId: string;
  readonly memoryRecordIds: readonly string[];
  readonly knowledgeEntryIds: readonly string[];
  readonly cognitionAppendSeqs: readonly number[];
  readonly revisedCognitionAppendSeqs: readonly number[];
}

/** One bounded page of a Mind's Knowledge collection. */
export interface MindcoreKnowledgePage {
  readonly entries: readonly MindcoreKnowledgeEntry[];
  readonly nextCursor?: string | null;
}

/** Lifecycle status of a Memory candidate returned by `listCandidates`. */
export type MindcoreCandidateStatus = "pending" | "consumed";

/** Request passed to `listCandidates` (`mindcore-nshm@0.3.0`). */
export interface MindcoreListCandidatesRequest {
  readonly subjectId?: string | null;
  readonly profileSubject?: boolean | null;
  readonly status?: MindcoreCandidateStatus | null;
  readonly limit?: number | null;
  readonly cursor?: string | null;
}

/** One candidate returned by `listCandidates` (`mindcore-nshm@0.3.0`). */
export interface MindcoreCandidate {
  readonly candidateId: string;
  readonly spaceId: string;
  readonly subjectId: string;
  readonly status: MindcoreCandidateStatus;
  readonly revision: number;
  readonly captureScope: unknown;
  readonly classification: unknown;
  readonly provenance: unknown;
  readonly proposed?: unknown | null;
  readonly consumedBy?: unknown | null;
  readonly contentDigest?: string | null;
  readonly occurredAt?: string | null;
  readonly expiresAt?: string | null;
  readonly createdAt: string;
  readonly extensions: unknown;
}

/** One page of a subject's Memory candidates (`mindcore-nshm@0.3.0`). */
export interface MindcoreCandidatePage {
  readonly candidates: readonly MindcoreCandidate[];
  readonly nextCursor?: string | null;
}

/** Request passed to `assembleMindFrame` (`mindcore-nshm@0.3.0`). */
export interface MindcoreAssembleMindFrameRequest {
  readonly recall: {
    readonly subject: string;
    readonly selection: unknown;
    readonly maxItems: number;
    readonly maxBytes?: number | null;
    readonly query?: string | null;
    readonly cursor?: string | null;
  };
  readonly counterpartyId: string;
  readonly sceneCtx: string;
  readonly retrieval: {
    readonly text: string;
    readonly query?: unknown | null;
    readonly k: number;
    readonly perDocumentCap: number;
  };
  readonly budget: number;
  readonly minReserve?: number | null;
  readonly now: string;
  readonly hostExt?: unknown | null;
  readonly watermark?: unknown | null;
}

/** One hard rule admitted into `m1` of a `MindcoreMindFrame`. */
export interface MindcoreFrameRule {
  readonly collection: string;
  readonly entryId: string;
  readonly sectionId?: string | null;
  readonly kind: string;
  readonly body: unknown;
}

/** One soft-procedure section admitted into `m1Proc` of a `MindcoreMindFrame`. */
export interface MindcoreFrameProcedure {
  readonly collection: string;
  readonly entryId: string;
  readonly sectionId: string;
  readonly kind: string;
  readonly position: number;
  readonly byteSize: number;
  readonly oversized: boolean;
  readonly body?: unknown | null;
  readonly handle: {
    readonly collection: string;
    readonly entryId: string;
    readonly version: number;
    readonly sectionId: string;
    readonly byteStart: number;
    readonly byteEnd: number;
    readonly spanDigest: string;
  };
}

/** Token accounting reported in `completenessFlags.tokenMeter`. */
export interface MindcoreFrameTokenMeter {
  readonly total: number;
  readonly minReserve: number;
  readonly m0: number;
  readonly m1Hard: number;
  readonly m1Proc: number;
  readonly m2: number;
  readonly mDelta: number;
  readonly m2Remain: number;
}

/** Whether one retrieval channel served a frame query (`mindcore-nshm@0.4.0`). */
export type MindcoreChannelReadiness = "served" | "unavailable";

/** Retrieval channel readiness reported in `completenessFlags.retrievalReadiness` (`mindcore-nshm@0.4.0`). */
export interface MindcoreFrameRetrievalReadiness {
  readonly lexical: MindcoreChannelReadiness;
  readonly vector: MindcoreChannelReadiness;
  readonly truncated: number;
}

/** Decisions, omissions, and token accounting reported beside a `MindcoreMindFrame`. */
export interface MindcoreFrameCompletenessFlags {
  readonly ruleOverflow: boolean;
  readonly overflowHalt: boolean;
  readonly overflowedRuleIds: readonly string[];
  readonly overflowNeededTokens: number;
  readonly overflowBudget: number;
  readonly conflictPending: boolean;
  readonly conflictIds: readonly string[];
  readonly suppressed: readonly string[];
  readonly unanchored: readonly string[];
  readonly truncated: readonly string[];
  readonly tokenMeter: MindcoreFrameTokenMeter;
  readonly retrievalReadiness?: MindcoreFrameRetrievalReadiness | null;
}

/** One assembled deterministic `MindFrame` (`mindcore-nshm@0.4.0`). */
export interface MindcoreMindFrame {
  readonly m0: string;
  readonly m1: readonly MindcoreFrameRule[];
  readonly m1Proc: readonly MindcoreFrameProcedure[];
  readonly m2: readonly unknown[];
  readonly mDelta: string;
  readonly modHints: readonly string[];
  readonly completenessFlags: MindcoreFrameCompletenessFlags;
  readonly watermark: unknown;
  readonly hostExtKeys: readonly string[];
  readonly cognition?: unknown | null;
  readonly facts: readonly unknown[];
}

/** Request passed to `supersedeKnowledge` (`mindcore-nshm@0.3.0`). */
export interface MindcoreSupersedeKnowledgeRequest {
  readonly idempotencyKey?: string;
  readonly entryId: string;
  readonly expectedBaseRevision: number;
  readonly supersedingEntryId: string;
}

/** Request passed to `revokeKnowledge` (`mindcore-nshm@0.3.0`). */
export interface MindcoreRevokeKnowledgeRequest {
  readonly idempotencyKey?: string;
  readonly entryId: string;
  readonly expectedBaseRevision?: number | null;
}

/** One Knowledge retire answer (`supersedeKnowledge` / `revokeKnowledge`, `mindcore-nshm@0.3.0`). */
export interface MindcoreKnowledgeRetireResult {
  readonly entryId: string;
  readonly revision: number;
  readonly supersededBy?: string | null;
  readonly receipt: unknown;
  readonly replayed: boolean;
}

/** Options passed to `listRetiredKnowledge` (`mindcore-nshm@0.4.0`). */
export interface MindcoreListRetiredKnowledgeOptions {
  readonly limit?: number;
  readonly cursor?: string | null;
}

/** One retired (superseded or revoked) Knowledge entry (`mindcore-nshm@0.4.0`). */
export interface MindcoreKnowledgeRetiredEntry {
  readonly entryId: string;
  readonly revision: number;
  readonly supersededBy?: string | null;
  readonly revokedAt?: string | null;
  readonly entry: MindcoreKnowledgeEntry;
}

/** One page of a Mind's retired Knowledge entries (`mindcore-nshm@0.4.0`). */
export interface MindcoreKnowledgeRetiredPage {
  readonly entries: readonly MindcoreKnowledgeRetiredEntry[];
  readonly nextCursor?: string | null;
}

/** One node of a persisted supersession history chain (`mindcore-nshm@0.4.0`). */
export interface MindcoreKnowledgeHistoryNode {
  readonly entryId: string;
  readonly revision: number;
  readonly supersededBy?: string | null;
  readonly revokedAt?: string | null;
  readonly entry: MindcoreKnowledgeEntry;
  readonly revisions: readonly number[];
}

/** One entry's persisted supersession history chain, oldest predecessor first (`mindcore-nshm@0.4.0`). */
export interface MindcoreKnowledgeHistoryChain {
  readonly entryId: string;
  readonly nodes: readonly MindcoreKnowledgeHistoryNode[];
  readonly cycle: boolean;
  readonly truncated: boolean;
}

/** Request passed to `updateRecord` (`mindcore-nshm@0.4.0`). */
export interface MindcoreUpdateRecordRequest {
  readonly idempotencyKey?: string;
  readonly recordId: string;
  readonly expectedRevision: number;
  readonly content: unknown;
}

/** One Memory record update's answer (`mindcore-nshm@0.4.0`). */
export interface MindcoreUpdateRecordResult {
  readonly recordId: string;
  readonly revision: number;
  readonly receipt: unknown;
}

/** Request passed to `deleteRecord` (`mindcore-nshm@0.4.0`). */
export interface MindcoreDeleteRecordRequest {
  readonly idempotencyKey?: string;
  readonly recordId: string;
  readonly expectedRevision: number;
  readonly reason?: string | null;
}

/** One Memory record deletion's answer (`mindcore-nshm@0.4.0`). */
export interface MindcoreDeleteRecordResult {
  readonly recordId: string;
  readonly tombstoned: boolean;
  readonly receipt: unknown;
}

/**
 * Request passed to `recallContext`.
 *
 * `maxBytes` is measured in UTF-8 bytes (matching Mindcore's `maxTokens` byte semantics).
 */
export interface MindcoreRecallContextRequest {
  readonly query: string;
  /** Budget in UTF-8 bytes (1 byte == 1 Mindcore token). Defaults to `DEFAULT_RECALL_CONTEXT_MAX_BYTES`. */
  readonly maxBytes?: number;
  /**
   * Optional byte reserve guaranteed to the Knowledge slot before bidirectional water-filling.
   * Must be a safe integer `>= 0`. When omitted, Mindcore defaults to `floor(maxTokens / 2)`;
   * values above `maxTokens` clamp to `maxTokens` upstream.
   */
  readonly knowledgeReserve?: number;
  /** Read selection mode sent as `recall.selection.mode`. Defaults to `"subject_all"`. */
  readonly selectionMode?: MindcoreSelectionMode;
  /** Context ids forwarded when `selectionMode` is `"selected_contexts"`. */
  readonly contextIds?: readonly string[];
  /** When `false`, skips the `knowledgeListPage` fallback merge when `pack.knowledge` is empty. */
  readonly includeKnowledgeFallback?: boolean;
  /** When `true`, superseded/tombstoned items are kept but strictly ranked after active ones. */
  readonly includeSuperseded?: boolean;
  readonly kinds?: readonly string[];
  readonly subjectId?: string;
}

/** Options for listing profile records scoped to `subj_${mindId}`. */
export interface MindcoreListProfileRecordsOptions {
  readonly limit?: number;
  readonly includeSuperseded?: boolean;
  readonly kind?: string;
}

/** Input for submitting a candidate memory record (`capture`). */
export interface MindcoreCaptureRequest {
  readonly idempotencyKey?: string;
  readonly kind?: string;
  readonly content: string;
  readonly subjectId?: string;
  readonly sourceAnchor?: MindcoreSourceAnchor;
  readonly provenance?: unknown;
  readonly extensions?: unknown;
}

/** Input for reviewing a candidate memory record (serialized per `mindId` in the bridge). */
export interface MindcoreReviewRequest {
  readonly candidateId: string;
  readonly decision: MindcoreReviewDecision;
  readonly reason?: string;
  readonly supersedesId?: string;
  readonly payload?: unknown;
}

/** Input for absorbing reviewed items into authoritative memory/knowledge (serialized per `mindId`). */
export interface MindcoreAbsorbRequest {
  readonly runId?: string;
  readonly candidateIds?: readonly string[];
  readonly sourceAnchor?: MindcoreSourceAnchor;
  readonly extensions?: unknown;
  readonly payload?: unknown;
}

/** Input for adopting an entry from another Mind (serialized per `mindId`). */
export interface MindcoreAdoptRequest {
  readonly sourceMindId: string;
  readonly recordId?: string;
  readonly entryId?: string;
  readonly reason?: string;
  readonly payload?: unknown;
}

/** Metadata describing a Mind registered in the authority store. */
export interface MindcoreMindInfo {
  readonly mindId: string;
  readonly label?: string;
  readonly createdAt?: string;
  readonly metadata?: unknown;
}

/** Request to create a Mind. */
export interface MindcoreCreateMindRequest {
  readonly mindId: string;
  readonly label?: string;
  readonly metadata?: unknown;
}

/** Grant issued to a principal for accessing a Mind. */
export interface MindcoreGrant {
  readonly grantId: string;
  readonly mindId: string;
  readonly principalId: string;
  readonly permissions: readonly string[];
  readonly createdAt?: string;
  readonly expiresAt?: string | null;
  readonly revokedAt?: string | null;
}

/** Request to issue a principal grant on a Mind. */
export interface MindcoreIssueGrantRequest {
  readonly principalId: string;
  readonly permissions: readonly string[];
  readonly expiresAt?: string | null;
}

/** Request to start an ingestion run. */
export interface MindcoreStartIngestRequest {
  readonly runId?: string;
  readonly documentId?: string;
  readonly title?: string;
  readonly content: string;
  readonly source?: string;
  readonly perspective?: string;
  readonly metadata?: unknown;
}

/**
 * Structured role request emitted by `ingestStep`.
 *
 * `outputSchema` is passed through verbatim because Mindcore emits distinct Reviewer
 * schemas (with and without `kind`).
 */
export interface MindcoreRoleRequest {
  readonly callId: string;
  readonly documentId?: string;
  readonly role: string;
  readonly systemPrompt: string;
  /** Verbatim JSON schema emitted by Mindcore; never normalize or strip fields. */
  readonly outputSchema: unknown;
  readonly payload: unknown;
  readonly reasoningBudget: "low";
  readonly maxOutputBytes: number;
}

/** Reply submitted back to `ingestAnswer`. */
export interface MindcoreRoleReply {
  readonly callId: string;
  readonly documentId?: string;
  readonly role: string;
  readonly output: unknown;
  readonly rawText?: string;
}

/** State snapshot for an ingest run. */
export interface MindcoreIngestStatus {
  readonly runId: string;
  readonly state: "pending" | "running" | "completed" | "failed" | "cancelled" | string;
  readonly settledDocuments?: number;
  readonly memoryRecords?: number;
  readonly knowledgeEntries?: number;
  readonly carrierRevision?: number;
  readonly detail?: string;
  readonly error?: string;
}

/** One step yielded by `ingestStep`. */
export type MindcoreIngestStep =
  | { readonly kind: "request"; readonly request: MindcoreRoleRequest }
  | { readonly kind: "completed"; readonly status: MindcoreIngestStatus }
  | { readonly kind: "failed"; readonly status: MindcoreIngestStatus; readonly message: string };

/** Handle scoped to one opened Mind and principal. */
export interface MindcoreHandlePort {
  readonly mindId: string;
  readonly principalId: string;
  recallContext(request: MindcoreRecallContextRequest): Promise<MindcoreResult<MindcoreContextPack>>;
  listProfileRecords(
    options?: MindcoreListProfileRecordsOptions,
  ): Promise<MindcoreResult<readonly MindcoreMemoryRecord[]>>;
  profile?(): Promise<MindcoreResult<MindcoreProfileView | null>>;
  capture(request: MindcoreCaptureRequest): Promise<MindcoreResult<unknown>>;
  review(request: MindcoreReviewRequest): Promise<MindcoreResult<unknown>>;
  absorb(request?: MindcoreAbsorbRequest): Promise<MindcoreResult<unknown>>;
  adopt(request: MindcoreAdoptRequest): Promise<MindcoreResult<unknown>>;
  issueGrant(request: MindcoreIssueGrantRequest): Promise<MindcoreResult<MindcoreGrant>>;
  listGrants(): Promise<MindcoreResult<readonly MindcoreGrant[]>>;
  revokeGrant(grantId: string): Promise<MindcoreResult<void>>;
  startIngest(request: MindcoreStartIngestRequest): Promise<MindcoreResult<MindcoreIngestStatus>>;
  ingestStep(runId: string): Promise<MindcoreResult<MindcoreIngestStep>>;
  ingestAnswer(runId: string, reply: MindcoreRoleReply): Promise<MindcoreResult<MindcoreIngestStatus>>;
  ingestStatus(runId: string): Promise<MindcoreResult<MindcoreIngestStatus>>;
  runContributions(runId: string): Promise<MindcoreResult<MindcoreRunContributions>>;
  knowledgeListPage(options?: {
    readonly limit?: number;
    readonly cursor?: string | null;
  }): Promise<MindcoreResult<MindcoreKnowledgePage>>;
  listCandidates?(
    request?: MindcoreListCandidatesRequest,
  ): Promise<MindcoreResult<MindcoreCandidatePage>>;
  assembleMindFrame?(
    request: MindcoreAssembleMindFrameRequest,
  ): Promise<MindcoreResult<MindcoreMindFrame>>;
  supersedeKnowledge?(
    request: MindcoreSupersedeKnowledgeRequest,
  ): Promise<MindcoreResult<MindcoreKnowledgeRetireResult>>;
  revokeKnowledge?(
    request: MindcoreRevokeKnowledgeRequest,
  ): Promise<MindcoreResult<MindcoreKnowledgeRetireResult>>;
  listRetiredKnowledge?(
    options?: MindcoreListRetiredKnowledgeOptions,
  ): Promise<MindcoreResult<MindcoreKnowledgeRetiredPage>>;
  knowledgeHistory?(entryId: string): Promise<MindcoreResult<MindcoreKnowledgeHistoryChain>>;
  updateRecord?(
    request: MindcoreUpdateRecordRequest,
  ): Promise<MindcoreResult<MindcoreUpdateRecordResult>>;
  deleteRecord?(
    request: MindcoreDeleteRecordRequest,
  ): Promise<MindcoreResult<MindcoreDeleteRecordResult>>;
  close(): Promise<MindcoreResult<void>>;
}

/** Client-level port covering Mind lifecycle and read/write promotion. */
export interface MindcoreClientPort {
  accessMode(): MindcoreAccessMode;
  tryPromoteWriter(): Promise<MindcoreResult<MindcoreAccessMode>>;
  createMind(request: MindcoreCreateMindRequest): Promise<MindcoreResult<MindcoreMindInfo>>;
  getMind(mindId: string): Promise<MindcoreResult<MindcoreMindInfo | null>>;
  listMinds(): Promise<MindcoreResult<readonly MindcoreMindInfo[]>>;
  saveProfile(mindId: string, input: MindcoreProfileInput): Promise<MindcoreResult<MindcoreProfileView>>;
  openMind(mindId: string): Promise<MindcoreResult<MindcoreHandlePort>>;
  openMindAs(mindId: string, principalId: string): Promise<MindcoreResult<MindcoreHandlePort>>;
  close(): Promise<MindcoreResult<void>>;
}

/** Callback invoked by `driveIngestLoop` to fulfill one verbatim `MindcoreRoleRequest`. */
export type MindcoreRoleRunner = (
  request: MindcoreRoleRequest,
) => Promise<unknown | MindcoreResult<unknown>>;

/** Options controlling `driveIngestLoop`. */
export interface DriveIngestLoopOptions {
  readonly maxSteps: number;
  readonly maxOutputBytes: number;
}

/** Terminal outcome produced by `driveIngestLoop`. */
export interface DriveIngestLoopOutcome {
  readonly status: MindcoreIngestStatus;
  readonly stepsExecuted: number;
}

/** Default output byte cap applied to structured ingest replies. */
export const DEFAULT_INGEST_MAX_OUTPUT_BYTES = 8_192;

const FACTORY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;

function scopeDenied(message: string): MindcoreResult<never> {
  return { ok: false, code: "SCOPE_DENIED", message };
}

function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || WINDOWS_ABS_RE.test(path);
}

function stripTrailingSeparators(path: string): string {
  if (path === "/" || /^[A-Za-z]:[\\/]$/.test(path)) {
    return path.replace(/[\\/]+$/, "");
  }
  return path.replace(/[\\/]+$/, "");
}

function hasParentTraversalSegment(path: string): boolean {
  return path.split(/[\\/]/).some((segment) => segment === "..");
}

/**
 * Computes the UTF-8 byte length of a string without depending on `node:buffer`
 * or `TextEncoder`, matching Mindcore's `maxTokens` UTF-8 byte accounting.
 */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        // Unpaired surrogate encodes to U+FFFD (3 bytes) in UTF-8.
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** Returns the profile subject identifier used by Mindcore perspective ingest. */
export function profileSubjectIdFor(mindId: string): string {
  return `subj_${mindId}`;
}

/**
 * Resolves and validates the Mind directory and its derived `journal` subdirectory
 * location strictly inside `${dataDir}/hub/mind` or `${dataDir}/factories/${factoryId}/mind`.
 */
export function resolveMindDirectory(
  dataDir: string,
  scope: MindcoreScope,
): MindcoreResult<MindcoreDirectoryLayout> {
  if (typeof dataDir !== "string" || dataDir.length === 0 || dataDir.trim().length === 0) {
    return scopeDenied("Mindcore dataDir must be a non-empty absolute path.");
  }
  if (dataDir.includes("\0")) {
    return scopeDenied("Mindcore dataDir must not contain NUL bytes.");
  }
  if (!isAbsolutePath(dataDir)) {
    return scopeDenied("Mindcore dataDir must be an absolute path.");
  }
  if (hasParentTraversalSegment(dataDir)) {
    return scopeDenied("Mindcore dataDir must not contain parent traversal segments.");
  }

  const root = stripTrailingSeparators(dataDir);

  if (scope.kind === "hub") {
    const mindDir = `${root}/hub/mind`;
    return {
      ok: true,
      value: {
        mindDir,
        journalDir: `${mindDir}/journal`,
      },
    };
  }

  if (scope.kind === "factory") {
    const factoryId = scope.factoryId;
    if (typeof factoryId !== "string" || factoryId.length === 0) {
      return scopeDenied("Mindcore factoryId must be a non-empty string.");
    }
    if (
      factoryId.includes("\0") ||
      factoryId.includes("/") ||
      factoryId.includes("\\") ||
      factoryId.includes("..") ||
      !FACTORY_ID_RE.test(factoryId)
    ) {
      return scopeDenied("Mindcore factoryId contains disallowed characters or escapes scope.");
    }
    const mindDir = `${root}/factories/${factoryId}/mind`;
    return {
      ok: true,
      value: {
        mindDir,
        journalDir: `${mindDir}/journal`,
      },
    };
  }

  return scopeDenied("Unsupported Mindcore scope kind.");
}

function isTruthyTombstone(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (typeof value === "string") return value.trim().length > 0;
  return true;
}

function isSupersededStatus(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "superseded" || normalized === "tombstoned";
}

function hasNonEmptyRef(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Returns `true` when a record or knowledge entry is marked superseded or tombstoned,
 * inspecting top-level fields and optional `extensions` metadata.
 */
export function isSupersededRecord(record: MindcoreSupersedable): boolean {
  if (isSupersededStatus(record.status)) return true;
  if (isTruthyTombstone(record.tombstone)) return true;
  if (hasNonEmptyRef(record.supersededBy) || hasNonEmptyRef(record.superseded_by)) return true;

  if (isPlainObject(record.extensions)) {
    const ext = record.extensions;
    if (ext.superseded === true) return true;
    if (isSupersededStatus(ext.status)) return true;
    if (isTruthyTombstone(ext.tombstone)) return true;
    if (hasNonEmptyRef(ext.supersededBy) || hasNonEmptyRef(ext.superseded_by)) return true;
  }

  return false;
}

const DOTTED_MINDCORE_KEY_PREFIX = "mindcore.";

function validateQuoteSpan(
  span: unknown,
): MindcoreResult<{ readonly start: number; readonly end: number }> {
  if (!isPlainObject(span)) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "Mindcore quote_span must be a plain object.",
    };
  }
  const { start, end } = span;
  if (
    typeof start !== "number" ||
    !Number.isInteger(start) ||
    start < 0 ||
    typeof end !== "number" ||
    !Number.isInteger(end) ||
    end < start
  ) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "Mindcore quote_span requires integer start >= 0 and end >= start.",
    };
  }
  return { ok: true, value: { start, end } };
}

/**
 * Validates caller-supplied `extensions`, rejecting non-objects and flat dotted keys such as
 * `"mindcore.source_id"` or `"mindcore.quote_span"`.
 */
export function validateMindcoreExtensions(
  extensions: unknown,
): MindcoreResult<Record<string, unknown> | undefined> {
  if (extensions === undefined || extensions === null) {
    return { ok: true, value: undefined };
  }
  if (!isPlainObject(extensions)) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "Mindcore extensions must be a plain object.",
    };
  }
  for (const key of Object.keys(extensions)) {
    if (key.startsWith(DOTTED_MINDCORE_KEY_PREFIX)) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        message: "Mindcore extensions must nest under extensions.mindcore instead of flat dotted keys.",
      };
    }
  }
  if (extensions.mindcore !== undefined) {
    if (!isPlainObject(extensions.mindcore)) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        message: "Mindcore extensions.mindcore must be a plain object.",
      };
    }
    const mc = extensions.mindcore;
    if (
      mc.source_id !== undefined &&
      (typeof mc.source_id !== "string" || mc.source_id.trim().length === 0)
    ) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        message: "Mindcore extensions.mindcore.source_id must be a non-empty string.",
      };
    }
    if (mc.quote_span !== undefined) {
      const spanCheck = validateQuoteSpan(mc.quote_span);
      if (!spanCheck.ok) return spanCheck;
    }
  }
  return { ok: true, value: extensions };
}

/**
 * Builds nested `extensions.mindcore.{source_id, quote_span}` for `capture`/`absorb`,
 * validating integer `start >= 0`, `end >= start`, non-empty `sourceId`, and rejecting
 * non-object `extra` or flat dotted keys such as `"mindcore.source_id"`.
 */
export function buildCaptureExtensions(
  anchor: MindcoreSourceAnchor,
  extra?: unknown,
): MindcoreResult<Record<string, unknown>> {
  if (typeof anchor.sourceId !== "string" || anchor.sourceId.trim().length === 0) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "Mindcore sourceAnchor.sourceId must be a non-empty string.",
    };
  }
  if (
    typeof anchor.start !== "number" ||
    !Number.isInteger(anchor.start) ||
    anchor.start < 0 ||
    typeof anchor.end !== "number" ||
    !Number.isInteger(anchor.end) ||
    anchor.end < anchor.start
  ) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "Mindcore sourceAnchor requires integer start >= 0 and end >= start.",
    };
  }
  const extraCheck = validateMindcoreExtensions(extra);
  if (!extraCheck.ok) {
    return extraCheck;
  }
  const baseExtra = extraCheck.value ?? {};
  const existingMindcore = isPlainObject(baseExtra.mindcore) ? baseExtra.mindcore : {};
  return {
    ok: true,
    value: {
      ...baseExtra,
      mindcore: {
        ...existingMindcore,
        source_id: anchor.sourceId,
        quote_span: { start: anchor.start, end: anchor.end },
      },
    },
  };
}

/**
 * Validates optional `recallContext.knowledgeReserve` (safe integer `>= 0`).
 */
export function validateKnowledgeReserve(
  value: unknown,
): MindcoreResult<number | undefined> {
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "Mindcore recallContext knowledgeReserve must be a safe integer >= 0.",
    };
  }
  return { ok: true, value: value === 0 ? 0 : value };
}

/**
 * Removes superseded/tombstoned entries by default. When `includeSuperseded` is `true`,
 * stably partitions active entries strictly before superseded entries.
 *
 * `mindcore-nshm@0.3.0` round-trips
 * `extensions` verbatim and passes through non-null `tombstone` bags on readback.
 */
export function filterAndRankSuperseded<T extends MindcoreSupersedable>(
  items: readonly T[],
  options?: { readonly includeSuperseded?: boolean },
): T[] {
  const active: T[] = [];
  const superseded: T[] = [];

  for (const item of items) {
    if (isSupersededRecord(item)) {
      superseded.push(item);
    } else {
      active.push(item);
    }
  }

  if (options?.includeSuperseded === true) {
    return [...active, ...superseded];
  }
  return active;
}

function isMindcoreResult(value: unknown): value is MindcoreResult<unknown> {
  if (!isPlainObject(value)) return false;
  if (value.ok === true && "value" in value) return true;
  if (
    value.ok === false &&
    typeof value.code === "string" &&
    typeof value.message === "string" &&
    (MINDCORE_ERROR_CODES as readonly string[]).includes(value.code)
  ) {
    return true;
  }
  return false;
}

/**
 * Drives a Mindcore ingest run to completion while enforcing:
 * - verbatim forwarding of `request.outputSchema` (covering both Reviewer schema variants),
 * - `reasoningBudget: "low"`,
 * - explicit `maxOutputBytes` cap on every step, and
 * - bounded `maxSteps` execution.
 */
export async function driveIngestLoop(
  handle: Pick<MindcoreHandlePort, "ingestStep" | "ingestAnswer">,
  runId: string,
  runner: MindcoreRoleRunner,
  options: DriveIngestLoopOptions,
): Promise<MindcoreResult<DriveIngestLoopOutcome>> {
  const maxSteps = Math.max(1, Math.floor(options.maxSteps));
  const maxOutputBytes = Math.max(1, Math.floor(options.maxOutputBytes));

  for (let stepIndex = 0; stepIndex < maxSteps; stepIndex++) {
    const stepResult = await handle.ingestStep(runId);
    if (!stepResult.ok) {
      return stepResult;
    }

    const step = stepResult.value;
    if (step.kind === "completed") {
      return {
        ok: true,
        value: {
          status: step.status,
          stepsExecuted: stepIndex,
        },
      };
    }

    if (step.kind === "failed") {
      return {
        ok: false,
        code: "INTERNAL_ERROR",
        message: step.message || step.status.error || step.status.detail || "Mindcore ingest failed.",
      };
    }

    // Preserve `outputSchema` verbatim (never clone/strip/rewrite Reviewer schemas).
    const request: MindcoreRoleRequest = {
      callId: step.request.callId,
      ...(step.request.documentId !== undefined ? { documentId: step.request.documentId } : {}),
      role: step.request.role,
      systemPrompt: step.request.systemPrompt,
      outputSchema: step.request.outputSchema,
      payload: step.request.payload,
      reasoningBudget: "low",
      maxOutputBytes,
    };

    let runnerOutput: unknown;
    try {
      runnerOutput = await runner(request);
    } catch (error) {
      return {
        ok: false,
        code: "INTERNAL_ERROR",
        message: error instanceof Error ? error.message : "Mindcore ingest runner threw an error.",
      };
    }

    let outputValue = runnerOutput;
    if (isMindcoreResult(runnerOutput)) {
      if (!runnerOutput.ok) {
        return runnerOutput;
      }
      outputValue = runnerOutput.value;
    }

    let serialized: string;
    try {
      serialized = typeof outputValue === "string" ? outputValue : JSON.stringify(outputValue);
    } catch {
      return {
        ok: false,
        code: "INVALID_INPUT",
        message: "Mindcore ingest runner output is not JSON-serializable.",
      };
    }

    if (utf8ByteLength(serialized) > maxOutputBytes) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        message: `Mindcore ingest runner output exceeded maxOutputBytes (${maxOutputBytes}).`,
      };
    }

    const answerResult = await handle.ingestAnswer(runId, {
      callId: request.callId,
      ...(request.documentId !== undefined ? { documentId: request.documentId } : {}),
      role: request.role,
      output: outputValue,
      ...(typeof outputValue === "string" ? { rawText: outputValue } : {}),
    });

    if (!answerResult.ok) {
      return answerResult;
    }

    if (answerResult.value.state === "completed") {
      return {
        ok: true,
        value: {
          status: answerResult.value,
          stepsExecuted: stepIndex + 1,
        },
      };
    }

    if (answerResult.value.state === "failed") {
      return {
        ok: false,
        code: "INTERNAL_ERROR",
        message:
          answerResult.value.error || answerResult.value.detail || "Mindcore ingest run failed.",
      };
    }
  }

  return {
    ok: false,
    code: "INTERNAL_ERROR",
    message: `Mindcore ingest exceeded maxSteps (${maxSteps}).`,
  };
}
