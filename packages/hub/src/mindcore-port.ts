/**
 * Stable, version-neutral port between the Hub and the embedded Mindcore runtime.
 *
 * This module has zero imports from `"mindcore"` or any Node built-in so swapping the
 * transitional `mindcore-nshm 0.2.0-alpha.1` binding for a future multi-process upstream
 * release only requires changing `apps/desktop/src/mindcore-bridge.ts`.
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
export type MindcoreAccessMode = "read_write" | "read_only";

/** Resolved on-disk directory layout for a validated Mindcore scope. */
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

/**
 * Request passed to `recallContext`.
 *
 * `maxBytes` is measured in UTF-8 bytes (matching Mindcore's `maxTokens` byte semantics).
 */
export interface MindcoreRecallContextRequest {
  readonly query: string;
  /** Budget in UTF-8 bytes (1 byte == 1 Mindcore token). */
  readonly maxBytes: number;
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
  readonly provenance?: unknown;
  readonly extensions?: unknown;
}

/** Input for reviewing a candidate memory record (serialized per `mindId` in the bridge). */
export interface MindcoreReviewRequest {
  readonly candidateId: string;
  readonly decision: "accept" | "reject" | "supersede" | "defer" | string;
  readonly reason?: string;
  readonly supersedesId?: string;
  readonly payload?: unknown;
}

/** Input for absorbing reviewed items into authoritative memory/knowledge (serialized per `mindId`). */
export interface MindcoreAbsorbRequest {
  readonly runId?: string;
  readonly candidateIds?: readonly string[];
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
  close(): Promise<MindcoreResult<void>>;
}

/** Client-level port covering Mind lifecycle and read/write promotion. */
export interface MindcoreClientPort {
  accessMode(): MindcoreAccessMode;
  tryPromoteWriter(): Promise<MindcoreResult<MindcoreAccessMode>>;
  createMind(request: MindcoreCreateMindRequest): Promise<MindcoreResult<MindcoreMindInfo>>;
  getMind(mindId: string): Promise<MindcoreResult<MindcoreMindInfo | null>>;
  listMinds(): Promise<MindcoreResult<readonly MindcoreMindInfo[]>>;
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
 * Resolves and validates the Mind directory and its required `journal` subdirectory
 * strictly inside `${dataDir}/hub/mind` or `${dataDir}/factories/${factoryId}/mind`.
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
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

/**
 * Removes superseded/tombstoned entries by default. When `includeSuperseded` is `true`,
 * stably partitions active entries strictly before superseded entries.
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
