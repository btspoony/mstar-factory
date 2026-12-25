/**
 * The strict `mstar-intent/v1` protocol core: one fenced JSON block per Foreman turn,
 * receiver-owned identifiers, at most one repair, intent-before-effect persistence over
 * the Hub's single-writer store, and deterministic A-13 base-HEAD enforcement.
 *
 * Intent log contract: `foreman_intents` is the authoritative single-writer Hub turn-intent log.
 * The per-factory `factory_intent_log` table in `@mstar-factory/node` (`notepad.sqlite`) is the
 * legacy notepad log preserved for backwards compatibility until callers migrate. Canonical
 * `dispatch_id` values use `${factoryId}/${orderId}/${cellId}/${attemptNo}` (4 canonical
 * segments); legacy 3-part `${orderId}/${cellId}/${attemptNo}` and opaque keys are accepted
 * read-only via `parseDispatchId`/`normalizeLegacyIntentRow`.
 */
import type { LeaseDb } from "@mstar-factory/node";

export const INTENT_VERSION = 1 as const;

export const INTENT_ACTIONS = ["dispatch", "reply", "stop", "none"] as const;

export type IntentAction = (typeof INTENT_ACTIONS)[number];

/**
 * The engine-neutral Foreman turn preamble: the smallest text that tells a model to answer
 * with one fenced `mstar-intent` block. It names no engine, host or path.
 */
export const INTENT_PROTOCOL_INSTRUCTION = [
  "mstar-intent/v1 protocol: every reply must contain exactly one fenced block whose info string is mstar-intent and whose body is one JSON object with exactly these four keys:",
  '{"v":1,"action":"dispatch","cell_id":"main","task":"<non-empty task or reply>"}',
  "v is 1; action is one of dispatch, reply, stop, none; cell_id and task are non-empty strings.",
  "task must not contain NUL, must not start with - (ignoring leading whitespace), and is capped at 64 KiB.",
  'Use action "dispatch" only to start a worker on cell_id, placing any shell, test, edit or commit request inside task (do not refuse because direct execution is disabled in this turn); use "reply", "stop" or "none" otherwise.',
  "No other mstar-intent block, extra key or info string is allowed.",
].join("\n");

export interface ForemanIntent {
  readonly v: 1;
  readonly action: IntentAction;
  readonly cellId: string;
  readonly task: string;
}

export type IntentParseErrorCode =
  | "INTENT_MISSING"
  | "INTENT_MULTIPLE"
  | "INTENT_FENCE_INVALID"
  | "INTENT_JSON_INVALID"
  | "INTENT_SCHEMA_INVALID";

export interface IntentParseFailure {
  readonly ok: false;
  readonly code: IntentParseErrorCode;
}

export type IntentParseResult =
  | { readonly ok: true; readonly intent: ForemanIntent }
  | IntentParseFailure;

export interface IntentContext {
  readonly factoryId: string;
  readonly orderId: string;
  readonly cellId: string;
  readonly attemptNo: number | string;
  readonly dispatchId: string;
}

export type IntentAdmissionResult =
  | { readonly ok: true; readonly dispatchId: string }
  | { readonly ok: false; readonly code: "INTENT_CELL_MISMATCH" };

export type IntentRepairPlan =
  | { readonly needed: true; readonly prompt: string }
  | { readonly needed: false; readonly stop: "REPAIR_EXHAUSTED" };

export type ShotMode =
  | { readonly mode: "structured_shot"; readonly fallbackToText: true }
  | { readonly mode: "text" };

export type NormalizedReclaimTreeExit = "gone" | "alive" | "unverified";

export interface ReclaimTreeExitLike {
  readonly state?: string;
}

export interface ReclaimProofLike {
  readonly class?: string;
  readonly treeExit?: string | ReclaimTreeExitLike | null;
  readonly tree_exit?: string | ReclaimTreeExitLike | null;
}

export const WORKER_OUTPUT_OPEN = "<<<MSTAR_WORKER_OUTPUT>>>";
export const WORKER_OUTPUT_CLOSE = "<<<END_MSTAR_WORKER_OUTPUT>>>";
const ESCAPED_WORKER_OUTPUT_CLOSE = "<<<ESCAPED_END_MSTAR_WORKER_OUTPUT>>>";

const INTENT_KEYS = ["v", "action", "cell_id", "task"] as const;

interface FencedBlock {
  readonly info: string;
  readonly body: string;
  readonly closed: boolean;
}

const FENCE_OPEN = /^[ \t]*(`{3,})(.*)$/;
const FENCE_CLOSE = /^[ \t]*(`{3,})[ \t]*$/;

function isIntentAction(value: string): value is IntentAction {
  return (INTENT_ACTIONS as readonly string[]).includes(value);
}

function scanFencedBlocks(text: string): readonly FencedBlock[] {
  const lines = text.split(/\r?\n/);
  const blocks: FencedBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    const open = FENCE_OPEN.exec(line);
    if (!open) {
      index += 1;
      continue;
    }
    const fence = open[1] ?? "";
    const info = (open[2] ?? "").trim();
    const body: string[] = [];
    let closed = false;
    let next = index + 1;
    for (; next < lines.length; next += 1) {
      const candidate = lines[next] ?? "";
      const close = FENCE_CLOSE.exec(candidate);
      if (close && (close[1] ?? "").length >= fence.length) {
        closed = true;
        break;
      }
      body.push(candidate);
    }
    blocks.push({ info, body: body.join("\n"), closed });
    index = closed ? next + 1 : lines.length;
  }
  return blocks;
}

function schemaInvalid(): IntentParseFailure {
  return { ok: false, code: "INTENT_SCHEMA_INVALID" };
}

function intentFromValue(value: unknown): IntentParseResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return schemaInvalid();
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== INTENT_KEYS.length ||
    !INTENT_KEYS.every((key) => Object.hasOwn(record, key))
  ) {
    return schemaInvalid();
  }
  const version = record.v;
  const action = record.action;
  const cellId = record.cell_id;
  const task = record.task;
  if (version !== INTENT_VERSION) return schemaInvalid();
  if (typeof action !== "string" || !isIntentAction(action)) return schemaInvalid();
  if (typeof cellId !== "string" || cellId.length === 0) return schemaInvalid();
  if (typeof task !== "string" || task.length === 0) return schemaInvalid();
  return {
    ok: true,
    intent: { v: INTENT_VERSION, action, cellId, task },
  };
}

/**
 * Accepts exactly one backtick fence whose info string is `mstar-intent` and whose body is
 * one JSON object with the closed four-key schema. No JSON is read outside a fence.
 */
export function parseMstarIntent(text: string): IntentParseResult {
  const blocks = scanFencedBlocks(text);
  if (blocks.length === 0) return { ok: false, code: "INTENT_MISSING" };
  if (blocks.length > 1) return { ok: false, code: "INTENT_MULTIPLE" };
  const block = blocks[0];
  if (!block || !block.closed || block.info !== "mstar-intent") {
    return { ok: false, code: "INTENT_FENCE_INVALID" };
  }
  let value: unknown;
  try {
    value = JSON.parse(block.body.trim());
  } catch {
    return { ok: false, code: "INTENT_JSON_INVALID" };
  }
  return intentFromValue(value);
}

/** The receiver owns the dispatch id: model text only supplies the cell it intends. */
export function admitIntent(intent: ForemanIntent, context: IntentContext): IntentAdmissionResult {
  if (intent.cellId !== context.cellId) {
    return { ok: false, code: "INTENT_CELL_MISMATCH" };
  }
  return { ok: true, dispatchId: context.dispatchId };
}

export function buildRepairPrompt(parse: IntentParseFailure): string {
  return [
    `Your previous reply did not contain a valid mstar-intent block (${parse.code}).`,
    "Reply again with exactly one fenced block whose info string is mstar-intent and whose JSON object has exactly these four keys:",
    '{"v":1,"action":"dispatch"|"reply"|"stop"|"none","cell_id":"<non-empty>","task":"<non-empty>"}',
    "Do not add other keys, a second fenced block, or text outside the block.",
  ].join("\n");
}

export function planIntentRepair(parse: IntentParseFailure, attempt: number): IntentRepairPlan {
  if (attempt < 1) return { needed: true, prompt: buildRepairPrompt(parse) };
  return { needed: false, stop: "REPAIR_EXHAUSTED" };
}

export function structuredShotSchema(): unknown {
  return {
    type: "object",
    additionalProperties: false,
    required: [...INTENT_KEYS],
    properties: {
      v: { const: INTENT_VERSION },
      action: { enum: [...INTENT_ACTIONS] },
      cell_id: { type: "string", minLength: 1 },
      task: { type: "string", minLength: 1 },
    },
  };
}

export function intentFromStructuredShot(value: unknown): IntentParseResult {
  return intentFromValue(value);
}

export function shotModeFor(supportsStructuredShot: boolean): ShotMode {
  if (supportsStructuredShot) return { mode: "structured_shot", fallbackToText: true };
  return { mode: "text" };
}

/** Escapes any closing delimiter the worker emits so its text cannot leave the envelope. */
export function wrapWorkerOutput(output: string): string {
  const escaped = output.split(WORKER_OUTPUT_CLOSE).join(ESCAPED_WORKER_OUTPUT_CLOSE);
  return `${WORKER_OUTPUT_OPEN}\n${escaped}\n${WORKER_OUTPUT_CLOSE}`;
}

export type WorkerReclaimStatus = "reclaimed" | "unverified";

export interface WorkerReportBlock {
  readonly reclaimStatus: WorkerReclaimStatus;
  readonly wrappedOutput: string;
  readonly text: string;
}

/**
 * Formats untrusted worker output for a Foreman follow-up turn: wraps the output via
 * `wrapWorkerOutput` and attaches honest reclaim status from `isReclaimedProof` outside the
 * untrusted delimiter envelope.
 */
export function formatWorkerReportBlock(
  output: string,
  reclaimProof?: ReclaimProofLike | null,
): WorkerReportBlock {
  const reclaimStatus: WorkerReclaimStatus = isReclaimedProof(reclaimProof)
    ? "reclaimed"
    : "unverified";
  const wrappedOutput = wrapWorkerOutput(output);
  return {
    reclaimStatus,
    wrappedOutput,
    text: `reclaim_status: ${reclaimStatus}\n${wrappedOutput}`,
  };
}

export function normalizeReclaimTreeExit(
  proofOrTreeExit: ReclaimProofLike | string | null | undefined,
): NormalizedReclaimTreeExit {
  const treeExit =
    typeof proofOrTreeExit === "string"
      ? proofOrTreeExit
      : (proofOrTreeExit?.treeExit ?? proofOrTreeExit?.tree_exit);
  const state = typeof treeExit === "object" && treeExit !== null ? treeExit.state : treeExit;
  if (state === "gone" || state === "zombies_only") return "gone";
  if (state === "alive") return "alive";
  return "unverified";
}

export function isReclaimedProof(proof: ReclaimProofLike | null | undefined): boolean {
  return proof?.class === "Reclaimed" && normalizeReclaimTreeExit(proof) === "gone";
}

export type IntentStatus = "pending" | "applied" | "failed";

export interface IntentReceipt {
  readonly ok: boolean;
  readonly workerAddress?: string;
  readonly code?: string;
}

export interface RecordedIntent {
  readonly intentId: string;
  readonly factoryId: string;
  readonly orderId: string;
  readonly cellId: string;
  readonly dispatchId: string;
  readonly action: IntentAction;
  readonly task: string;
  readonly status: IntentStatus;
  readonly receipt: IntentReceipt | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RecordIntentInput {
  readonly context: IntentContext;
  readonly intent: ForemanIntent;
  readonly intentId?: string;
  readonly now?: number;
}

export interface ApplyIntentReceiptInput extends IntentReceipt {
  readonly now?: number;
}

export interface BaseHeadRecord {
  readonly dispatchId: string;
  readonly factoryId: string;
  readonly cellId: string;
  readonly baseHead: string;
  readonly recordedAt: string;
}

export interface RecordBaseHeadInput {
  readonly factoryId: string;
  readonly cellId: string;
  readonly dispatchId: string;
  readonly baseHead: string;
  readonly now?: number;
}

export type BaseHeadDeltaResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: "BASE_HEAD_CHANGED";
      readonly baseHead: string;
      readonly observedHead: string;
    };

export interface IntentOutboxDeps {
  readonly db: LeaseDb;
  readonly dispatch: (
    intent: ForemanIntent,
    context: IntentContext,
  ) => Promise<IntentReceipt>;
  readonly now?: () => number;
}

export interface IntentOutboxInput {
  readonly context: IntentContext;
  readonly text: string;
  readonly repair?: (prompt: string) => Promise<string>;
}

export type IntentOutboxResult =
  | {
      readonly ok: true;
      readonly intent: ForemanIntent;
      readonly receipt: IntentReceipt;
      readonly intentId: string;
    }
  | { readonly ok: false; readonly code: string; readonly intentId?: string };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS foreman_intents (
  intent_id TEXT PRIMARY KEY,
  factory_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  cell_id TEXT NOT NULL,
  dispatch_id TEXT NOT NULL,
  action TEXT NOT NULL,
  task TEXT NOT NULL,
  status TEXT NOT NULL,
  receipt TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS foreman_dispatch_base_head (
  dispatch_id TEXT PRIMARY KEY,
  factory_id TEXT NOT NULL,
  cell_id TEXT NOT NULL,
  base_head TEXT NOT NULL,
  recorded_at TEXT NOT NULL
)`;

const INTENT_COLUMNS =
  "intent_id, factory_id, order_id, cell_id, dispatch_id, action, task, status, receipt, created_at, updated_at";

const BASE_HEAD_COLUMNS = "dispatch_id, factory_id, cell_id, base_head, recorded_at";

export function ensureIntentSchema(db: LeaseDb): void {
  db.connection.exec(SCHEMA);
}

interface IntentRow {
  readonly intent_id: string;
  readonly factory_id: string;
  readonly order_id: string;
  readonly cell_id: string;
  readonly dispatch_id: string;
  readonly action: string;
  readonly task: string;
  readonly status: string;
  readonly receipt: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface BaseHeadRow {
  readonly dispatch_id: string;
  readonly factory_id: string;
  readonly cell_id: string;
  readonly base_head: string;
  readonly recorded_at: string;
}

function parseStoredReceipt(raw: string | null): IntentReceipt | null {
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (typeof value !== "object" || value === null) return null;
    const record = value as Record<string, unknown>;
    if (typeof record.ok !== "boolean") return null;
    return {
      ok: record.ok,
      ...(typeof record.workerAddress === "string"
        ? { workerAddress: record.workerAddress }
        : {}),
      ...(typeof record.code === "string" ? { code: record.code } : {}),
    };
  } catch {
    return null;
  }
}

function toIntent(row: IntentRow): RecordedIntent {
  return {
    intentId: row.intent_id,
    factoryId: row.factory_id,
    orderId: row.order_id,
    cellId: row.cell_id,
    dispatchId: row.dispatch_id,
    action: row.action as IntentAction,
    task: row.task,
    status: row.status as IntentStatus,
    receipt: parseStoredReceipt(row.receipt),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toBaseHead(row: BaseHeadRow): BaseHeadRecord {
  return {
    dispatchId: row.dispatch_id,
    factoryId: row.factory_id,
    cellId: row.cell_id,
    baseHead: row.base_head,
    recordedAt: row.recorded_at,
  };
}

function readIntent(db: LeaseDb, intentId: string): RecordedIntent | null {
  const row = db.connection
    .prepare(`SELECT ${INTENT_COLUMNS} FROM foreman_intents WHERE intent_id = ?`)
    .get(intentId) as unknown as IntentRow | undefined;
  return row ? toIntent(row) : null;
}

export function intentIdFor(context: IntentContext, action: IntentAction): string {
  return `${context.dispatchId}:${action}`;
}

export type ParsedDispatchId =
  | {
      readonly kind: "canonical";
      readonly factoryId: string;
      readonly orderId: string;
      readonly cellId: string;
      readonly attemptNo: string;
      readonly dispatchId: string;
    }
  | {
      readonly kind: "legacy-3part";
      readonly orderId: string;
      readonly cellId: string;
      readonly attemptNo: string;
      readonly dispatchId: string;
    }
  | {
      readonly kind: "legacy";
      readonly raw: string;
    };

/**
 * Formats the canonical 4-segment `dispatch_id` as `${factoryId}/${orderId}/${cellId}/${attemptNo}`
 * so dispatch ids never collide across factories.
 */
export function formatDispatchId(
  factoryId: string,
  orderId: string,
  cellId: string,
  attemptNo: number | string,
): string {
  const attempt = String(attemptNo);
  if (
    factoryId.length === 0 ||
    orderId.length === 0 ||
    cellId.length === 0 ||
    attempt.length === 0 ||
    factoryId.includes("/") ||
    orderId.includes("/") ||
    cellId.includes("/") ||
    attempt.includes("/")
  ) {
    throw new Error("dispatch_id segments must be non-empty and contain no '/'");
  }
  return `${factoryId}/${orderId}/${cellId}/${attempt}`;
}

/**
 * Parses a canonical 4-segment `${factoryId}/${orderId}/${cellId}/${attemptNo}` dispatch id,
 * a legacy 3-segment `${orderId}/${cellId}/${attemptNo}` id, or returns `{ kind: "legacy", raw }`
 * for opaque legacy `factory_intent_log` keys without throwing.
 */
export function parseDispatchId(dispatchId: string): ParsedDispatchId {
  const parts = dispatchId.split("/");
  if (
    parts.length === 4 &&
    parts[0] !== undefined &&
    parts[1] !== undefined &&
    parts[2] !== undefined &&
    parts[3] !== undefined &&
    parts[0].length > 0 &&
    parts[1].length > 0 &&
    parts[2].length > 0 &&
    parts[3].length > 0
  ) {
    return {
      kind: "canonical",
      factoryId: parts[0],
      orderId: parts[1],
      cellId: parts[2],
      attemptNo: parts[3],
      dispatchId,
    };
  }
  if (
    parts.length === 3 &&
    parts[0] !== undefined &&
    parts[1] !== undefined &&
    parts[2] !== undefined &&
    parts[0].length > 0 &&
    parts[1].length > 0 &&
    parts[2].length > 0
  ) {
    return {
      kind: "legacy-3part",
      orderId: parts[0],
      cellId: parts[1],
      attemptNo: parts[2],
      dispatchId,
    };
  }
  return { kind: "legacy", raw: dispatchId };
}

/** Raw row shape of the legacy per-factory `factory_intent_log` table (`notepad.sqlite`). */
export interface LegacyIntentLogRow {
  readonly intent_id: string;
  readonly cell_id: string | null;
  readonly intent_type: string;
  readonly resource_ref: string;
  readonly idempotency_key: string;
  readonly state: string;
  readonly created_at: string;
}

/** Read-only unified projection across `foreman_intents` and legacy `factory_intent_log`. */
export interface UnifiedIntentView {
  readonly source: "foreman_intents" | "factory_intent_log";
  readonly intentId: string;
  readonly factoryId: string | null;
  readonly orderId: string | null;
  readonly cellId: string | null;
  readonly dispatchId: string;
  readonly action: IntentAction | null;
  readonly legacyIntentType: string | null;
  readonly task: string;
  readonly status: IntentStatus;
  readonly receipt: IntentReceipt | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Maps a legacy `factory_intent_log` row into the read-only unified intent view. */
export function normalizeLegacyIntentRow(
  row: LegacyIntentLogRow,
  factoryId?: string,
): UnifiedIntentView {
  const parsed = parseDispatchId(row.idempotency_key);
  let status: IntentStatus;
  let receipt: IntentReceipt | null;
  if (row.state === "pending") {
    status = "pending";
    receipt = null;
  } else if (row.state === "committed") {
    status = "applied";
    receipt = { ok: true };
  } else if (row.state === "rolled_back") {
    status = "failed";
    receipt = { ok: false, code: "LEGACY_ROLLED_BACK" };
  } else {
    status = "failed";
    receipt = { ok: false, code: "LEGACY_STATE_UNKNOWN" };
  }
  const hasSegments = parsed.kind === "canonical" || parsed.kind === "legacy-3part";
  return {
    source: "factory_intent_log",
    intentId: row.intent_id,
    factoryId: factoryId ?? (parsed.kind === "canonical" ? parsed.factoryId : null),
    orderId: hasSegments ? parsed.orderId : null,
    cellId: row.cell_id ?? (hasSegments ? parsed.cellId : null),
    dispatchId: row.idempotency_key,
    action: null,
    legacyIntentType: row.intent_type,
    task: row.resource_ref,
    status,
    receipt,
    createdAt: row.created_at,
    updatedAt: row.created_at,
  };
}

function foremanRowToUnifiedView(row: RecordedIntent): UnifiedIntentView {
  return {
    source: "foreman_intents",
    intentId: row.intentId,
    factoryId: row.factoryId,
    orderId: row.orderId,
    cellId: row.cellId,
    dispatchId: row.dispatchId,
    action: row.action,
    legacyIntentType: null,
    task: row.task,
    status: row.status,
    receipt: row.receipt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * Unifies authoritative `foreman_intents` rows and legacy `factory_intent_log` rows into a
 * single read-only projection ordered newest-first (`createdAt` desc, then `intentId` desc).
 */
export function reconcileIntentViews(
  foremanRows: readonly RecordedIntent[],
  legacyRows: readonly LegacyIntentLogRow[],
  factoryId?: string,
): readonly UnifiedIntentView[] {
  const unified: UnifiedIntentView[] = [
    ...foremanRows.map(foremanRowToUnifiedView),
    ...legacyRows.map((row) => normalizeLegacyIntentRow(row, factoryId)),
  ];
  return unified.sort((a, b) => {
    const byTime = b.createdAt.localeCompare(a.createdAt);
    if (byTime !== 0) return byTime;
    return b.intentId.localeCompare(a.intentId);
  });
}

export const CRASH_RECOVERY_STALE_PENDING = "CRASH_RECOVERY_STALE_PENDING" as const;

export interface ReconcileStalePendingOptions {
  readonly maxAgeMs: number;
  /** Optional explicit staleness cutoff (ms) overriding `now - maxAgeMs` while `now` stamps `updated_at`. */
  readonly cutoffMs?: number;
  readonly now?: number;
}

/**
 * Startup-safe crash recovery sweep: transitions `pending` rows in `foreman_intents` strictly
 * older than the cutoff (`options.cutoffMs ?? now - maxAgeMs`) to `failed` with
 * `{ ok: false, code: "CRASH_RECOVERY_STALE_PENDING" }`.
 * Uses an atomic `WHERE status = 'pending'` predicate per row so repeated calls are idempotent.
 */
export function reconcileStalePendingIntents(
  db: LeaseDb,
  options: ReconcileStalePendingOptions,
): readonly string[] {
  if (!Number.isFinite(options.maxAgeMs) || options.maxAgeMs < 0) {
    throw new Error("maxAgeMs must be a non-negative finite number");
  }
  if (options.cutoffMs !== undefined && !Number.isFinite(options.cutoffMs)) {
    throw new Error("cutoffMs must be a finite number");
  }
  const nowMs = options.now ?? Date.now();
  const cutoffMs = options.cutoffMs ?? nowMs - options.maxAgeMs;
  const updatedAt = new Date(nowMs).toISOString();
  const receipt = JSON.stringify({
    ok: false,
    code: CRASH_RECOVERY_STALE_PENDING,
  } satisfies IntentReceipt);
  const candidates = pendingIntents(db);
  const update = db.connection.prepare(
    "UPDATE foreman_intents SET status = 'failed', receipt = ?, updated_at = ? WHERE intent_id = ? AND status = 'pending'",
  );
  const swept: string[] = [];
  for (const row of candidates) {
    const createdMs = Date.parse(row.createdAt);
    if (!Number.isFinite(createdMs) || createdMs >= cutoffMs) continue;
    const result = update.run(receipt, updatedAt, row.intentId);
    if (result.changes > 0) swept.push(row.intentId);
  }
  return swept;
}

export function recordIntent(db: LeaseDb, input: RecordIntentInput): RecordedIntent {
  const intentId = input.intentId ?? intentIdFor(input.context, input.intent.action);
  const existing = readIntent(db, intentId);
  if (existing) return existing;
  const at = new Date(input.now ?? Date.now()).toISOString();
  db.connection
    .prepare(
      `INSERT INTO foreman_intents (${INTENT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      intentId,
      input.context.factoryId,
      input.context.orderId,
      input.context.cellId,
      input.context.dispatchId,
      input.intent.action,
      input.intent.task,
      "pending",
      null,
      at,
      at,
    );
  return {
    intentId,
    factoryId: input.context.factoryId,
    orderId: input.context.orderId,
    cellId: input.context.cellId,
    dispatchId: input.context.dispatchId,
    action: input.intent.action,
    task: input.intent.task,
    status: "pending",
    receipt: null,
    createdAt: at,
    updatedAt: at,
  };
}

export function applyIntentReceipt(
  db: LeaseDb,
  intentId: string,
  input: ApplyIntentReceiptInput,
): RecordedIntent {
  const existing = readIntent(db, intentId);
  if (!existing) throw new Error(`unknown intent: ${intentId}`);
  if (existing.status !== "pending") return existing;
  const status: IntentStatus = input.ok ? "applied" : "failed";
  const receipt: IntentReceipt = {
    ok: input.ok,
    ...(input.workerAddress !== undefined ? { workerAddress: input.workerAddress } : {}),
    ...(input.code !== undefined ? { code: input.code } : {}),
  };
  const updatedAt = new Date(input.now ?? Date.now()).toISOString();
  db.connection
    .prepare(
      "UPDATE foreman_intents SET status = ?, receipt = ?, updated_at = ? WHERE intent_id = ? AND status = 'pending'",
    )
    .run(status, JSON.stringify(receipt), updatedAt, intentId);
  return readIntent(db, intentId) ?? existing;
}

export function listIntents(db: LeaseDb, factoryId?: string): readonly RecordedIntent[] {
  const rows = (
    factoryId === undefined
      ? db.connection
          .prepare(
            `SELECT ${INTENT_COLUMNS} FROM foreman_intents ORDER BY created_at DESC, rowid DESC`,
          )
          .all()
      : db.connection
          .prepare(
            `SELECT ${INTENT_COLUMNS} FROM foreman_intents WHERE factory_id = ? ORDER BY created_at DESC, rowid DESC`,
          )
          .all(factoryId)
  ) as unknown as IntentRow[];
  return rows.map(toIntent);
}

export function pendingIntents(db: LeaseDb): readonly RecordedIntent[] {
  const rows = db.connection
    .prepare(
      `SELECT ${INTENT_COLUMNS} FROM foreman_intents WHERE status = 'pending' ORDER BY created_at ASC, rowid ASC`,
    )
    .all() as unknown as IntentRow[];
  return rows.map(toIntent);
}

export function recordBaseHead(db: LeaseDb, input: RecordBaseHeadInput): BaseHeadRecord {
  const recordedAt = new Date(input.now ?? Date.now()).toISOString();
  db.connection
    .prepare(
      "INSERT OR IGNORE INTO foreman_dispatch_base_head (dispatch_id, factory_id, cell_id, base_head, recorded_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run(input.dispatchId, input.factoryId, input.cellId, input.baseHead, recordedAt);
  const record = readBaseHead(db, input.dispatchId);
  if (!record) throw new Error("base head record missing after insert");
  return record;
}

export function readBaseHead(db: LeaseDb, dispatchId: string): BaseHeadRecord | null {
  const row = db.connection
    .prepare(`SELECT ${BASE_HEAD_COLUMNS} FROM foreman_dispatch_base_head WHERE dispatch_id = ?`)
    .get(dispatchId) as unknown as BaseHeadRow | undefined;
  return row ? toBaseHead(row) : null;
}

export function enforceBaseHeadDelta(
  record: BaseHeadRecord,
  observedHead: string,
): BaseHeadDeltaResult {
  if (record.baseHead === observedHead) return { ok: true };
  return {
    ok: false,
    code: "BASE_HEAD_CHANGED",
    baseHead: record.baseHead,
    observedHead,
  };
}

export async function runIntentOutbox(
  deps: IntentOutboxDeps,
  input: IntentOutboxInput,
): Promise<IntentOutboxResult> {
  let parsed = parseMstarIntent(input.text);
  if (!parsed.ok && input.repair) {
    const plan = planIntentRepair(parsed, 0);
    if (plan.needed) {
      const repairedText = await input.repair(plan.prompt);
      parsed = parseMstarIntent(repairedText);
    }
  }
  if (!parsed.ok) return { ok: false, code: parsed.code };

  const intent = parsed.intent;
  const admitted = admitIntent(intent, input.context);
  if (!admitted.ok) return { ok: false, code: admitted.code };

  const intentId = intentIdFor(input.context, intent.action);
  const existing = readIntent(deps.db, intentId);
  if (existing) {
    if (existing.status === "pending") {
      return { ok: false, code: "INTENT_PENDING", intentId };
    }
    if (existing.status === "failed") {
      return { ok: false, code: existing.receipt?.code ?? "DISPATCH_FAILED", intentId };
    }
    return { ok: true, intent, intentId, receipt: existing.receipt ?? { ok: true } };
  }

  const clock = deps.now ?? Date.now;
  recordIntent(deps.db, { context: input.context, intent, intentId, now: clock() });

  let outcome: IntentReceipt;
  try {
    outcome = await deps.dispatch(intent, input.context);
  } catch {
    outcome = { ok: false, code: "DISPATCH_FAILED" };
  }

  const receipt: IntentReceipt = outcome.ok
    ? {
        ok: true,
        ...(outcome.workerAddress !== undefined
          ? { workerAddress: outcome.workerAddress }
          : {}),
      }
    : {
        ok: false,
        ...(outcome.workerAddress !== undefined
          ? { workerAddress: outcome.workerAddress }
          : {}),
        code: outcome.code ?? "DISPATCH_FAILED",
      };
  const applied = applyIntentReceipt(deps.db, intentId, { ...receipt, now: clock() });
  if (!receipt.ok) {
    return { ok: false, code: receipt.code ?? "DISPATCH_FAILED", intentId };
  }
  return { ok: true, intent, intentId, receipt: applied.receipt ?? receipt };
}
