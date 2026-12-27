/**
 * Persistent hub inbox/outbox event kernel over the Hub's single-writer SQLite handle,
 * zero-LLM deterministic attention gate, L0/L1/L2 tier enforcement, and per-session scheduler.
 */
import { randomUUID } from "node:crypto";
import type { LeaseDb } from "@mstar-factory/node";
import type { Bus } from "./bus.ts";
import type { ConversationEntry } from "./foreman-conversation.ts";

export type EventTier = "L0" | "L1" | "L2";
export type InboxStatus = "pending" | "claimed" | "done" | "dead";
export type OutboxStatus = "pending" | "delivered" | "acknowledged";
export type ChiefMessageRole = "human" | "foreman" | "turn-failed";

/** Strict Unicode code-point budget for L2 decision card bodies. */
export const L2_MAX_CHARS = 450;
export const DEFAULT_INBOX_LEASE_MS = 30_000;
export const DEFAULT_INBOX_MAX_ATTEMPTS = 3;

export type OutboxErrorCode =
  | "L2_BODY_TOO_LONG"
  | "L2_CONCLUSION_REQUIRED"
  | "L2_PRESELECTION_FORBIDDEN";

export interface HubInboxEvent {
  readonly eventId: string;
  readonly dedupeKey: string;
  readonly sessionKey: string;
  readonly factoryId: string | null;
  readonly source: string;
  readonly eventType: string;
  readonly tier: EventTier;
  readonly payloadJson: string;
  readonly status: InboxStatus;
  readonly claimToken: string | null;
  readonly claimExpiresAt: number | null;
  readonly attempts: number;
  readonly lastError: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface EnqueueInboxEventInput {
  readonly eventId?: string;
  readonly dedupeKey: string;
  readonly sessionKey: string;
  readonly factoryId?: string | null;
  readonly source: string;
  readonly eventType: string;
  readonly tier: EventTier;
  readonly payload: unknown;
  readonly now?: number;
}

export interface EnqueueInboxEventResult {
  readonly outcome: "enqueued" | "duplicate";
  readonly event: HubInboxEvent;
}

export interface ClaimNextInboxEventOptions {
  readonly sessionKey?: string;
  readonly now?: number;
  readonly leaseMs?: number;
  readonly maxAttempts?: number;
  readonly excludeEventIds?: readonly string[];
}

export interface FailInboxEventOptions {
  readonly error: string;
  readonly maxAttempts?: number;
  readonly now?: number;
}

export interface ListInboxEventsFilter {
  readonly status?: InboxStatus;
  readonly sessionKey?: string;
  readonly factoryId?: string;
  readonly tier?: EventTier;
  readonly limit?: number;
}

export interface OutboxOption {
  readonly id: string;
  readonly label: string;
  readonly action?: string;
  readonly target?: string;
  readonly scope?: string;
  readonly risk?: string;
  readonly reversibleAlternative?: string;
}

export interface HubOutboxCard {
  readonly seq: number;
  readonly cardId: string;
  readonly factoryId: string | null;
  readonly tier: EventTier;
  readonly conclusion: string;
  readonly deliverableRef: string | null;
  readonly bundleId: string | null;
  readonly body: string;
  readonly options: readonly OutboxOption[] | null;
  readonly status: OutboxStatus;
  readonly createdAt: string;
  readonly deliveredAt: string | null;
  readonly acknowledgedAt: string | null;
}

export interface AppendOutboxCardInput {
  readonly cardId?: string;
  readonly factoryId?: string | null;
  readonly tier: EventTier;
  readonly conclusion: string;
  readonly deliverableRef?: string | null;
  readonly bundleId?: string | null;
  readonly body: string;
  readonly options?: readonly OutboxOption[];
  readonly now?: number;
}

export type AppendOutboxCardResult =
  | { readonly ok: true; readonly outcome: "appended" | "duplicate"; readonly card: HubOutboxCard }
  | { readonly ok: false; readonly code: OutboxErrorCode };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS hub_inbox (
  event_id         TEXT PRIMARY KEY,
  dedupe_key       TEXT NOT NULL UNIQUE,
  session_key      TEXT NOT NULL,
  factory_id       TEXT,
  source           TEXT NOT NULL,
  event_type       TEXT NOT NULL,
  tier             TEXT NOT NULL CHECK (tier IN ('L0','L1','L2')),
  payload_json     TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('pending','claimed','done','dead')) DEFAULT 'pending',
  claim_token      TEXT,
  claim_expires_at INTEGER,
  attempts         INTEGER NOT NULL DEFAULT 0,
  last_error       TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS hub_inbox_pending ON hub_inbox(status, session_key, created_at);

CREATE TABLE IF NOT EXISTS hub_outbox (
  seq              INTEGER PRIMARY KEY AUTOINCREMENT,
  card_id          TEXT NOT NULL UNIQUE,
  factory_id       TEXT,
  tier             TEXT NOT NULL CHECK (tier IN ('L0','L1','L2')),
  conclusion       TEXT NOT NULL,
  deliverable_ref  TEXT,
  bundle_id        TEXT,
  body             TEXT NOT NULL,
  options_json     TEXT,
  status           TEXT NOT NULL CHECK (status IN ('pending','delivered','acknowledged')) DEFAULT 'pending',
  created_at       TEXT NOT NULL,
  delivered_at     TEXT,
  acknowledged_at  TEXT
);

CREATE INDEX IF NOT EXISTS hub_outbox_cursor ON hub_outbox(status, seq);

CREATE TABLE IF NOT EXISTS hub_chief_messages (
  seq              INTEGER PRIMARY KEY AUTOINCREMENT,
  role             TEXT NOT NULL CHECK (role IN ('human','foreman','turn-failed')),
  text             TEXT NOT NULL,
  occurred_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS hub_tracked_dispatches (
  dispatch_id      TEXT PRIMARY KEY,
  factory_id       TEXT NOT NULL,
  worktree_handle  TEXT NOT NULL,
  worker_address   TEXT,
  created_at       INTEGER NOT NULL
);
`;

const INBOX_COLUMNS =
  "event_id, dedupe_key, session_key, factory_id, source, event_type, tier, payload_json, status, claim_token, claim_expires_at, attempts, last_error, created_at, updated_at";

const OUTBOX_COLUMNS =
  "seq, card_id, factory_id, tier, conclusion, deliverable_ref, bundle_id, body, options_json, status, created_at, delivered_at, acknowledged_at";

interface InboxRow {
  readonly event_id: string;
  readonly dedupe_key: string;
  readonly session_key: string;
  readonly factory_id: string | null;
  readonly source: string;
  readonly event_type: string;
  readonly tier: EventTier;
  readonly payload_json: string;
  readonly status: InboxStatus;
  readonly claim_token: string | null;
  readonly claim_expires_at: number | null;
  readonly attempts: number;
  readonly last_error: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface OutboxRow {
  readonly seq: number;
  readonly card_id: string;
  readonly factory_id: string | null;
  readonly tier: EventTier;
  readonly conclusion: string;
  readonly deliverable_ref: string | null;
  readonly bundle_id: string | null;
  readonly body: string;
  readonly options_json: string | null;
  readonly status: OutboxStatus;
  readonly created_at: string;
  readonly delivered_at: string | null;
  readonly acknowledged_at: string | null;
}

function toInboxEvent(row: InboxRow): HubInboxEvent {
  return {
    eventId: row.event_id,
    dedupeKey: row.dedupe_key,
    sessionKey: row.session_key,
    factoryId: row.factory_id,
    source: row.source,
    eventType: row.event_type,
    tier: row.tier,
    payloadJson: row.payload_json,
    status: row.status,
    claimToken: row.claim_token,
    claimExpiresAt: row.claim_expires_at,
    attempts: row.attempts,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toOutboxCard(row: OutboxRow): HubOutboxCard {
  return {
    seq: row.seq,
    cardId: row.card_id,
    factoryId: row.factory_id,
    tier: row.tier,
    conclusion: row.conclusion,
    deliverableRef: row.deliverable_ref,
    bundleId: row.bundle_id,
    body: row.body,
    options: row.options_json === null ? null : (JSON.parse(row.options_json) as readonly OutboxOption[]),
    status: row.status,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
    acknowledgedAt: row.acknowledged_at,
  };
}

function runImmediate<T>(db: LeaseDb, fn: () => T): T {
  db.connection.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.connection.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.connection.isTransaction) db.connection.exec("ROLLBACK");
    throw error;
  }
}

export function ensureHubEventSchema(db: LeaseDb): void {
  db.connection.exec(SCHEMA);
  const columns = db.connection.prepare("PRAGMA table_info(hub_outbox)").all() as unknown as readonly {
    readonly name: string;
  }[];
  if (!columns.some((column) => column.name === "bundle_id")) {
    db.connection.exec("ALTER TABLE hub_outbox ADD COLUMN bundle_id TEXT");
  }
}

interface ChiefMessageRow {
  readonly seq: number;
  readonly role: ChiefMessageRole;
  readonly text: string;
  readonly occurred_at: string;
}

export function appendChiefMessage(
  db: LeaseDb,
  input: { readonly role: ChiefMessageRole; readonly text: string; readonly occurredAt: string },
): ConversationEntry {
  db.connection
    .prepare("INSERT INTO hub_chief_messages (role, text, occurred_at) VALUES (?, ?, ?)")
    .run(input.role, input.text, input.occurredAt);
  const row = db.connection.prepare("SELECT last_insert_rowid() AS seq").get() as
    | { readonly seq?: number | bigint }
    | undefined;
  return {
    sequence: Number(row?.seq ?? 0),
    occurredAt: input.occurredAt,
    role: input.role,
    text: input.text,
  };
}

export function listChiefMessages(db: LeaseDb): ConversationEntry[] {
  const rows = db.connection
    .prepare("SELECT seq, role, text, occurred_at FROM hub_chief_messages ORDER BY seq ASC")
    .all() as unknown as ChiefMessageRow[];
  return rows.map((row) => ({
    sequence: row.seq,
    occurredAt: row.occurred_at,
    role: row.role,
    text: row.text,
  }));
}

export interface TrackedDispatchRow {
  readonly dispatchId: string;
  readonly factoryId: string;
  readonly worktreeHandle: string;
  readonly workerAddress: string | null;
  readonly createdAt: number;
}

export interface UpsertTrackedDispatchInput {
  readonly dispatchId: string;
  readonly factoryId: string;
  readonly worktreeHandle: string;
  readonly workerAddress?: string | null;
  readonly now?: number;
}

interface TrackedDispatchDbRow {
  readonly dispatch_id: string;
  readonly factory_id: string;
  readonly worktree_handle: string;
  readonly worker_address: string | null;
  readonly created_at: number;
}

function toTrackedDispatchRow(row: TrackedDispatchDbRow): TrackedDispatchRow {
  return {
    dispatchId: row.dispatch_id,
    factoryId: row.factory_id,
    worktreeHandle: row.worktree_handle,
    workerAddress: row.worker_address,
    createdAt: row.created_at,
  };
}

export function upsertTrackedDispatch(
  db: LeaseDb,
  input: UpsertTrackedDispatchInput,
): TrackedDispatchRow {
  const row: TrackedDispatchRow = {
    dispatchId: input.dispatchId,
    factoryId: input.factoryId,
    worktreeHandle: input.worktreeHandle,
    workerAddress: input.workerAddress ?? null,
    createdAt: input.now ?? Date.now(),
  };
  db.connection
    .prepare(
      `INSERT INTO hub_tracked_dispatches
         (dispatch_id, factory_id, worktree_handle, worker_address, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(dispatch_id) DO UPDATE SET
         factory_id = excluded.factory_id,
         worktree_handle = excluded.worktree_handle,
         worker_address = excluded.worker_address`,
    )
    .run(row.dispatchId, row.factoryId, row.worktreeHandle, row.workerAddress, row.createdAt);
  const persisted = db.connection
    .prepare(
      `SELECT dispatch_id, factory_id, worktree_handle, worker_address, created_at
       FROM hub_tracked_dispatches
       WHERE dispatch_id = ?`,
    )
    .get(row.dispatchId) as unknown as TrackedDispatchDbRow | undefined;
  if (persisted === undefined) {
    throw new Error(`hub_tracked_dispatches: failed to read back dispatch ${row.dispatchId}`);
  }
  return toTrackedDispatchRow(persisted);
}

export function listTrackedDispatches(db: LeaseDb): TrackedDispatchRow[] {
  const rows = db.connection
    .prepare(
      `SELECT dispatch_id, factory_id, worktree_handle, worker_address, created_at
       FROM hub_tracked_dispatches
       ORDER BY created_at ASC, dispatch_id ASC`,
    )
    .all() as unknown as TrackedDispatchDbRow[];
  return rows.map(toTrackedDispatchRow);
}

export function deleteTrackedDispatch(db: LeaseDb, dispatchId: string): boolean {
  const result = db.connection
    .prepare("DELETE FROM hub_tracked_dispatches WHERE dispatch_id = ?")
    .run(dispatchId);
  return result.changes > 0;
}

/** Validates L2 conclusion-first, length cap (Unicode code points), and zero-preselection rules. */
function validateOutboxInput(input: AppendOutboxCardInput): OutboxErrorCode | null {
  if (input.options !== undefined) {
    for (const option of input.options) {
      const record = option as unknown as Record<string, unknown>;
      if (record.preselected === true || record.default === true || record.selected === true) {
        return "L2_PRESELECTION_FORBIDDEN";
      }
    }
  }
  if (input.tier === "L2") {
    if (input.conclusion.trim().length === 0) {
      return "L2_CONCLUSION_REQUIRED";
    }
    if (Array.from(input.body).length > L2_MAX_CHARS) {
      return "L2_BODY_TOO_LONG";
    }
  }
  return null;
}

export function enqueueInboxEvent(db: LeaseDb, input: EnqueueInboxEventInput): EnqueueInboxEventResult {
  const at = input.now ?? Date.now();
  const iso = new Date(at).toISOString();
  const eventId = input.eventId ?? `evt-${randomUUID()}`;
  const payloadJson = JSON.stringify(input.payload ?? null);

  return runImmediate(db, () => {
    const insertResult = db.connection
      .prepare(
        `INSERT OR IGNORE INTO hub_inbox (${INBOX_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, 0, NULL, ?, ?)`,
      )
      .run(
        eventId,
        input.dedupeKey,
        input.sessionKey,
        input.factoryId ?? null,
        input.source,
        input.eventType,
        input.tier,
        payloadJson,
        iso,
        iso,
      );

    const row = db.connection
      .prepare(`SELECT ${INBOX_COLUMNS} FROM hub_inbox WHERE dedupe_key = ?`)
      .get(input.dedupeKey) as InboxRow | undefined;

    if (row === undefined) {
      throw new Error(`hub_inbox: eventId collision for ${eventId} without matching dedupeKey ${input.dedupeKey}`);
    }

    return {
      outcome: insertResult.changes > 0 ? "enqueued" : "duplicate",
      event: toInboxEvent(row),
    };
  });
}

export function claimNextInboxEvent(
  db: LeaseDb,
  options: ClaimNextInboxEventOptions = {},
): HubInboxEvent | null {
  const at = options.now ?? Date.now();
  const leaseMs = options.leaseMs ?? DEFAULT_INBOX_LEASE_MS;
  const maxAttempts = options.maxAttempts ?? DEFAULT_INBOX_MAX_ATTEMPTS;
  const iso = new Date(at).toISOString();
  const excluded = options.excludeEventIds ?? [];
  const excludeClause =
    excluded.length > 0 ? ` AND event_id NOT IN (${excluded.map(() => "?").join(", ")})` : "";

  return runImmediate(db, () => {
    // Retire expired claims that already exhausted attempts so they cannot block or loop forever.
    if (options.sessionKey !== undefined) {
      db.connection
        .prepare(
          `UPDATE hub_inbox
           SET status = 'dead', claim_token = NULL, claim_expires_at = NULL, updated_at = ?
           WHERE status = 'claimed'
             AND claim_expires_at IS NOT NULL
             AND claim_expires_at <= ?
             AND attempts >= ?
             AND session_key = ?`,
        )
        .run(iso, at, maxAttempts, options.sessionKey);
    } else {
      db.connection
        .prepare(
          `UPDATE hub_inbox
           SET status = 'dead', claim_token = NULL, claim_expires_at = NULL, updated_at = ?
           WHERE status = 'claimed'
             AND claim_expires_at IS NOT NULL
             AND claim_expires_at <= ?
             AND attempts >= ?`,
        )
        .run(iso, at, maxAttempts);
    }

    const row =
      options.sessionKey !== undefined
        ? (db.connection
            .prepare(
              `SELECT ${INBOX_COLUMNS} FROM hub_inbox
               WHERE (status = 'pending' OR (status = 'claimed' AND claim_expires_at IS NOT NULL AND claim_expires_at <= ?))
                 AND attempts < ?
                 AND session_key = ?${excludeClause}
               ORDER BY created_at DESC, rowid DESC
               LIMIT 1`,
            )
            .get(at, maxAttempts, options.sessionKey, ...excluded) as InboxRow | undefined)
        : (db.connection
            .prepare(
              `SELECT ${INBOX_COLUMNS} FROM hub_inbox
               WHERE (status = 'pending' OR (status = 'claimed' AND claim_expires_at IS NOT NULL AND claim_expires_at <= ?))
                 AND attempts < ?${excludeClause}
               ORDER BY created_at DESC, rowid DESC
               LIMIT 1`,
            )
            .get(at, maxAttempts, ...excluded) as InboxRow | undefined);

    if (row === undefined) {
      return null;
    }

    const claimToken = randomUUID();
    const claimExpiresAt = at + leaseMs;
    const updateResult = db.connection
      .prepare(
        `UPDATE hub_inbox
         SET status = 'claimed',
             claim_token = ?,
             claim_expires_at = ?,
             attempts = attempts + 1,
             updated_at = ?
         WHERE event_id = ?`,
      )
      .run(claimToken, claimExpiresAt, iso, row.event_id);

    if (updateResult.changes === 0) {
      return null;
    }

    return toInboxEvent({
      ...row,
      status: "claimed",
      claim_token: claimToken,
      claim_expires_at: claimExpiresAt,
      attempts: row.attempts + 1,
      updated_at: iso,
    });
  });
}

export function hasInboxDedupeKey(db: LeaseDb, dedupeKey: string): boolean {
  const row = db.connection
    .prepare("SELECT 1 AS present FROM hub_inbox WHERE dedupe_key = ? LIMIT 1")
    .get(dedupeKey) as { readonly present?: number } | undefined;
  return row !== undefined;
}

export function completeInboxEvent(
  db: LeaseDb,
  eventId: string,
  claimToken: string,
  now?: number,
): boolean {
  const iso = new Date(now ?? Date.now()).toISOString();
  const result = db.connection
    .prepare(
      `UPDATE hub_inbox
       SET status = 'done',
           claim_token = NULL,
           claim_expires_at = NULL,
           updated_at = ?
       WHERE event_id = ?
         AND status = 'claimed'
         AND claim_token = ?`,
    )
    .run(iso, eventId, claimToken);
  return result.changes > 0;
}

/** Returns a claimed event to pending without spending an attempt (takeover deferral). */
export function releaseInboxEvent(
  db: LeaseDb,
  eventId: string,
  claimToken: string,
  now?: number,
): boolean {
  const iso = new Date(now ?? Date.now()).toISOString();
  const result = db.connection
    .prepare(
      `UPDATE hub_inbox
       SET status = 'pending',
           claim_token = NULL,
           claim_expires_at = NULL,
           updated_at = ?
       WHERE event_id = ?
         AND claim_token = ?`,
    )
    .run(iso, eventId, claimToken);
  return result.changes > 0;
}

export function failInboxEvent(
  db: LeaseDb,
  eventId: string,
  claimToken: string,
  options: FailInboxEventOptions,
): HubInboxEvent | null {
  const at = options.now ?? Date.now();
  const iso = new Date(at).toISOString();
  const maxAttempts = options.maxAttempts ?? DEFAULT_INBOX_MAX_ATTEMPTS;

  return runImmediate(db, () => {
    const existing = db.connection
      .prepare(
        `SELECT ${INBOX_COLUMNS} FROM hub_inbox
         WHERE event_id = ?
           AND status = 'claimed'
           AND claim_token = ?`,
      )
      .get(eventId, claimToken) as InboxRow | undefined;

    if (existing === undefined) {
      return null;
    }

    const nextStatus: InboxStatus = existing.attempts >= maxAttempts ? "dead" : "pending";
    db.connection
      .prepare(
        `UPDATE hub_inbox
         SET status = ?,
             claim_token = NULL,
             claim_expires_at = NULL,
             last_error = ?,
             updated_at = ?
         WHERE event_id = ?
           AND status = 'claimed'
           AND claim_token = ?`,
      )
      .run(nextStatus, options.error, iso, eventId, claimToken);

    return toInboxEvent({
      ...existing,
      status: nextStatus,
      claim_token: null,
      claim_expires_at: null,
      last_error: options.error,
      updated_at: iso,
    });
  });
}

export function reclaimExpiredInboxClaims(
  db: LeaseDb,
  now?: number,
  maxAttempts: number = DEFAULT_INBOX_MAX_ATTEMPTS,
): number {
  const at = now ?? Date.now();
  const iso = new Date(at).toISOString();

  return runImmediate(db, () => {
    const deadResult = db.connection
      .prepare(
        `UPDATE hub_inbox
         SET status = 'dead',
             claim_token = NULL,
             claim_expires_at = NULL,
             updated_at = ?
         WHERE status = 'claimed'
           AND claim_expires_at IS NOT NULL
           AND claim_expires_at <= ?
           AND attempts >= ?`,
      )
      .run(iso, at, maxAttempts);

    const pendingResult = db.connection
      .prepare(
        `UPDATE hub_inbox
         SET status = 'pending',
             claim_token = NULL,
             claim_expires_at = NULL,
             updated_at = ?
         WHERE status = 'claimed'
           AND claim_expires_at IS NOT NULL
           AND claim_expires_at <= ?
           AND attempts < ?`,
      )
      .run(iso, at, maxAttempts);

    return deadResult.changes + pendingResult.changes;
  });
}

export function listInboxEvents(
  db: LeaseDb,
  filter: ListInboxEventsFilter = {},
): readonly HubInboxEvent[] {
  const clauses: string[] = [];
  const params: (string | number)[] = [];

  if (filter.status !== undefined) {
    clauses.push("status = ?");
    params.push(filter.status);
  }
  if (filter.sessionKey !== undefined) {
    clauses.push("session_key = ?");
    params.push(filter.sessionKey);
  }
  if (filter.factoryId !== undefined) {
    clauses.push("factory_id = ?");
    params.push(filter.factoryId);
  }
  if (filter.tier !== undefined) {
    clauses.push("tier = ?");
    params.push(filter.tier);
  }

  let sql = `SELECT ${INBOX_COLUMNS} FROM hub_inbox`;
  if (clauses.length > 0) {
    sql += ` WHERE ${clauses.join(" AND ")}`;
  }
  const limited = filter.limit !== undefined;
  sql += limited
    ? " ORDER BY created_at DESC, rowid DESC LIMIT ?"
    : " ORDER BY created_at ASC, rowid ASC";
  if (filter.limit !== undefined) {
    params.push(filter.limit);
  }

  const rows = db.connection.prepare(sql).all(...params) as unknown as InboxRow[];
  // A limit selects the newest window; reverse it back to chronological order inside that window.
  return (limited ? rows.reverse() : rows).map(toInboxEvent);
}

export function appendOutboxCard(db: LeaseDb, input: AppendOutboxCardInput): AppendOutboxCardResult {
  const validationError = validateOutboxInput(input);
  if (validationError !== null) {
    return { ok: false, code: validationError };
  }

  const at = input.now ?? Date.now();
  const iso = new Date(at).toISOString();
  const cardId = input.cardId ?? `card-${randomUUID()}`;
  const optionsJson = input.options === undefined ? null : JSON.stringify(input.options);

  return runImmediate(db, () => {
    const insertResult = db.connection
      .prepare(
        `INSERT OR IGNORE INTO hub_outbox
         (card_id, factory_id, tier, conclusion, deliverable_ref, bundle_id, body, options_json, status, created_at, delivered_at, acknowledged_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL)`,
      )
      .run(
        cardId,
        input.factoryId ?? null,
        input.tier,
        input.conclusion,
        input.deliverableRef ?? null,
        input.bundleId ?? null,
        input.body,
        optionsJson,
        iso,
      );

    const row = db.connection
      .prepare(`SELECT ${OUTBOX_COLUMNS} FROM hub_outbox WHERE card_id = ?`)
      .get(cardId) as OutboxRow | undefined;

    if (row === undefined) {
      throw new Error(`hub_outbox: failed to read back card ${cardId}`);
    }

    return {
      ok: true,
      outcome: insertResult.changes > 0 ? "appended" : "duplicate",
      card: toOutboxCard(row),
    };
  });
}

/** Latest unacknowledged decision cards (pending or delivered), oldest-first within the window. */
export function listUnacknowledgedOutboxCards(
  db: LeaseDb,
  limit: number = 200,
): readonly HubOutboxCard[] {
  const rows = db.connection
    .prepare(
      `SELECT ${OUTBOX_COLUMNS} FROM hub_outbox
       WHERE status IN ('pending', 'delivered')
       ORDER BY seq DESC
       LIMIT ?`,
    )
    .all(limit) as unknown as OutboxRow[];
  return rows.map(toOutboxCard).reverse();
}

export function readOutboxFromCursor(
  db: LeaseDb,
  afterSeq: number,
  limit: number = 100,
): readonly HubOutboxCard[] {
  const rows = db.connection
    .prepare(`SELECT ${OUTBOX_COLUMNS} FROM hub_outbox WHERE seq > ? ORDER BY seq ASC LIMIT ?`)
    .all(afterSeq, limit) as unknown as OutboxRow[];
  return rows.map(toOutboxCard);
}

export function markOutboxDelivered(db: LeaseDb, seq: number, now?: number): boolean {
  const iso = new Date(now ?? Date.now()).toISOString();
  const result = db.connection
    .prepare(
      `UPDATE hub_outbox
       SET status = 'delivered',
           delivered_at = ?
       WHERE seq = ?
         AND status = 'pending'`,
    )
    .run(iso, seq);
  return result.changes > 0;
}

export function acknowledgeOutboxCard(db: LeaseDb, cardId: string, now?: number): boolean {
  const iso = new Date(now ?? Date.now()).toISOString();
  const result = db.connection
    .prepare(
      `UPDATE hub_outbox
       SET status = 'acknowledged',
           acknowledged_at = ?
       WHERE card_id = ?
         AND status IN ('pending', 'delivered')`,
    )
    .run(iso, cardId);
  return result.changes > 0;
}

// ---------------------------------------------------------------------------
// Zero-LLM Deterministic Attention Gate
// ---------------------------------------------------------------------------

export interface AttentionGateOptions {
  readonly bus?: Bus;
  readonly db?: LeaseDb;
  readonly getDb?: () => LeaseDb | null;
  readonly cooldownMs?: number;
  readonly batchWindowMs?: number;
  readonly now?: () => number;
}

export interface AttentionEventInput {
  readonly sessionKey: string;
  readonly factoryId?: string;
  readonly nodeKey?: string;
  readonly source: string;
  readonly eventType: string;
  readonly summary?: string;
  readonly text?: string;
  readonly dedupeKey?: string;
  readonly state?: string;
  readonly explicitTier?: EventTier;
  readonly cardId?: string;
  readonly deliverableRef?: string | null;
  readonly bundleId?: string;
  readonly options?: readonly OutboxOption[];
  readonly payload?: unknown;
  readonly at?: number;
}

export interface CanvasProjectionUpdate {
  readonly factoryId: string;
  readonly nodeKey: string;
  readonly state: string;
  readonly summary?: string;
  readonly count: number;
  readonly lastAt: number;
}

export interface AttentionBatchItem {
  readonly eventId: string;
  readonly cardId: string;
  readonly dedupeKey: string;
  readonly sessionKey: string;
  readonly factoryId: string | null;
  readonly source: string;
  readonly eventType: string;
  readonly tier: EventTier;
  readonly summary: string;
  readonly count: number;
  readonly firstAt: number;
  readonly lastAt: number;
  readonly payload?: unknown;
  readonly deliverableRef?: string | null;
  readonly bundleId?: string;
  readonly options?: readonly OutboxOption[];
}

export interface AttentionFlushResult {
  readonly flushedAt: number;
  readonly l0Projections: readonly CanvasProjectionUpdate[];
  readonly l1Feed: readonly AttentionBatchItem[];
  readonly l2Interrupts: readonly AttentionBatchItem[];
  readonly suppressedCount: number;
}

export interface AttentionIngestResult {
  readonly tier: EventTier;
  readonly disposition: "projected" | "queued" | "coalesced" | "suppressed";
  readonly dedupeKey: string;
  readonly reason: string;
}

export interface AttentionGateStats {
  readonly received: number;
  readonly l0: number;
  readonly l1: number;
  readonly l2: number;
  readonly suppressed: number;
  readonly coalesced: number;
  readonly modelCalls: 0;
}

export interface AttentionGate {
  ingest(input: AttentionEventInput): AttentionIngestResult;
  readyToFlush(now?: number): boolean;
  flush(now?: number): AttentionFlushResult;
  pendingCount(): number;
  stats(): AttentionGateStats;
}

const L0_EXACT_TYPES = new Set([
  "title",
  "terminal.title",
  "spinner",
  "terminal.spinner",
  "heartbeat",
  "worker.heartbeat",
  "terminal.churn",
  "cursor",
  "resize",
  "terminal.resize",
  "tick",
  "progress.spinner",
]);

const L0_SUFFIXES = [".title", ".spinner", ".heartbeat", ".tick", ".cursor", ".resize"];

const L2_EXACT_TYPES = new Set([
  "decision.required",
  "approval.required",
  "permission.required",
  "auth.required",
  "human.required",
  "escalation",
  "error.fatal",
  "gate.blocked",
  "alarm",
  "conflict",
  "merge.conflict",
  "ci.blocked",
]);

const L2_SUFFIXES = [".required", ".blocked", ".alarm", ".escalation"];

// Spinner frames (Braille dots and ASCII bar spinners) and OSC/CSI control sequences.
const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const SPINNER_ONLY_RE = /^[\s⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏|/\\\-·.•●○◐◓◑◒]*$/;

function isChurnText(text: string | undefined): boolean {
  if (text === undefined) return false;
  const stripped = text.replace(ANSI_ESCAPE_RE, "");
  return stripped.length === 0 || SPINNER_ONLY_RE.test(stripped);
}

function classifyTier(input: AttentionEventInput): { readonly tier: EventTier; readonly reason: string } {
  if (input.explicitTier !== undefined) {
    return { tier: input.explicitTier, reason: `explicit-${input.explicitTier.toLowerCase()}` };
  }

  const normalizedType = input.eventType.trim().toLowerCase();

  if (L2_EXACT_TYPES.has(normalizedType) || L2_SUFFIXES.some((suffix) => normalizedType.endsWith(suffix))) {
    return { tier: "L2", reason: "l2-event-type" };
  }

  if (L0_EXACT_TYPES.has(normalizedType) || L0_SUFFIXES.some((suffix) => normalizedType.endsWith(suffix))) {
    return { tier: "L0", reason: "l0-churn-event-type" };
  }

  if (input.text !== undefined && isChurnText(input.text)) {
    return { tier: "L0", reason: "l0-spinner-or-ansi-churn" };
  }

  return { tier: "L1", reason: "l1-default-feed" };
}

function truncateCodePoints(text: string, maxChars: number): string {
  const chars = Array.from(text);
  return chars.length <= maxChars ? text : chars.slice(0, maxChars).join("");
}

/**
 * Pure deterministic zero-LLM attention gate. Never invokes any model dependency;
 * classifies churn as L0 Canvas projections, coalesces duplicates inside cooldownMs,
 * and batches L1/L2 outputs for flush(). When `db`/`getDb` is provided, flush() also
 * persists L1/L2 items to `hub_inbox` and L2 interrupt cards to `hub_outbox`.
 */
export function createAttentionGate(options: AttentionGateOptions = {}): AttentionGate {
  const bus = options.bus;
  const resolveDb = (): LeaseDb | null => options.getDb?.() ?? options.db ?? null;
  const cooldownMs = options.cooldownMs ?? 5_000;
  const batchWindowMs = options.batchWindowMs ?? 1_000;
  const clock = options.now ?? Date.now;

  const l0Pending = new Map<string, CanvasProjectionUpdate>();
  const l1Pending = new Map<string, AttentionBatchItem>();
  const l2Pending = new Map<string, AttentionBatchItem>();
  const lastEmittedAt = new Map<string, number>();

  let windowStartedAt: number | null = null;
  let suppressedSinceFlush = 0;
  let outboxSeq = 0;

  let received = 0;
  let l0Count = 0;
  let l1Count = 0;
  let l2Count = 0;
  let suppressed = 0;
  let coalesced = 0;

  function markWindow(at: number): void {
    if (windowStartedAt === null) {
      windowStartedAt = at;
    }
  }

  function inCooldown(key: string, at: number): boolean {
    if (cooldownMs <= 0) return false;
    const last = lastEmittedAt.get(key);
    return last !== undefined && at - last < cooldownMs;
  }

  function queueBatchItem(
    bucket: Map<string, AttentionBatchItem>,
    input: AttentionEventInput,
    tier: EventTier,
    dedupeKey: string,
    summary: string,
    at: number,
  ): AttentionIngestResult {
    const existing = bucket.get(dedupeKey);
    if (existing !== undefined) {
      bucket.set(dedupeKey, {
        ...existing,
        summary: summary || existing.summary,
        count: existing.count + 1,
        lastAt: at,
        payload: input.payload ?? existing.payload,
        ...(input.bundleId !== undefined ? { bundleId: input.bundleId } : {}),
      });
      coalesced += 1;
      markWindow(at);
      return { tier, disposition: "coalesced", dedupeKey, reason: "coalesced-in-batch" };
    }

    if (inCooldown(dedupeKey, at)) {
      suppressed += 1;
      suppressedSinceFlush += 1;
      return { tier, disposition: "suppressed", dedupeKey, reason: "cooldown-suppressed" };
    }

    const eventId = `gate-${randomUUID()}`;
    bucket.set(dedupeKey, {
      eventId,
      cardId: input.cardId ?? eventId,
      dedupeKey,
      sessionKey: input.sessionKey,
      factoryId: input.factoryId ?? null,
      source: input.source,
      eventType: input.eventType,
      tier,
      summary,
      count: 1,
      firstAt: at,
      lastAt: at,
      payload: input.payload,
      deliverableRef: input.deliverableRef ?? null,
      ...(input.bundleId !== undefined ? { bundleId: input.bundleId } : {}),
      ...(input.options !== undefined ? { options: input.options } : {}),
    });
    markWindow(at);

    return { tier, disposition: "queued", dedupeKey, reason: "queued-for-flush" };
  }

  return {
    ingest(input) {
      const at = input.at ?? clock();
      received += 1;

      const { tier, reason } = classifyTier(input);
      const summary = input.summary ?? input.text ?? input.eventType;
      const dedupeKey =
        input.dedupeKey ?? `${input.sessionKey}:${tier}:${input.source}:${input.eventType}:${summary}`;

      if (tier === "L0") {
        l0Count += 1;
        const factoryId = input.factoryId ?? "default";
        const nodeKey = input.nodeKey ?? input.sessionKey;
        const projectionKey = `${factoryId}:${nodeKey}`;
        const state = input.state ?? input.eventType;
        const existing = l0Pending.get(projectionKey);

        l0Pending.set(projectionKey, {
          factoryId,
          nodeKey,
          state,
          summary,
          count: (existing?.count ?? 0) + 1,
          lastAt: at,
        });
        markWindow(at);

        if (inCooldown(projectionKey, at)) {
          coalesced += 1;
          suppressed += 1;
          suppressedSinceFlush += 1;
          return { tier: "L0", disposition: "coalesced", dedupeKey, reason: `${reason}:cooldown` };
        }

        lastEmittedAt.set(projectionKey, at);
        bus?.emit({
          type: "canvas.state",
          factoryId,
          nodeKey,
          state,
          summary,
        });
        return { tier: "L0", disposition: "projected", dedupeKey, reason };
      }

      if (tier === "L2") {
        l2Count += 1;
        return queueBatchItem(l2Pending, input, "L2", dedupeKey, summary, at);
      }

      l1Count += 1;
      return queueBatchItem(l1Pending, input, "L1", dedupeKey, summary, at);
    },

    readyToFlush(now) {
      if (l0Pending.size === 0 && l1Pending.size === 0 && l2Pending.size === 0) {
        return false;
      }
      if (windowStartedAt === null) return false;
      return (now ?? clock()) - windowStartedAt >= batchWindowMs;
    },

    flush(now) {
      const flushedAt = now ?? clock();
      const l0Projections = Array.from(l0Pending.values());
      const l1Feed = Array.from(l1Pending.values());
      const l2Candidates = Array.from(l2Pending.values());
      const l2Interrupts: AttentionBatchItem[] = [];
      const suppressedCount = suppressedSinceFlush;

      l0Pending.clear();
      l1Pending.clear();
      l2Pending.clear();
      windowStartedAt = null;
      suppressedSinceFlush = 0;

      const activeDb = resolveDb();
      const persistInbox = (item: AttentionBatchItem): void => {
        if (activeDb === null) {
          bus?.emit({
            type: "hub.inbox",
            eventId: item.eventId,
            sessionKey: item.sessionKey,
            tier: item.tier,
            status: "pending",
          });
          return;
        }
        const meta = {
          summary: item.summary,
          count: item.count,
          firstAt: item.firstAt,
          lastAt: item.lastAt,
        };
        const rawPayload = item.payload;
        const payload =
          typeof rawPayload === "object" && rawPayload !== null && !Array.isArray(rawPayload)
            ? { ...(rawPayload as Record<string, unknown>), ...meta }
            : { ...meta, ...(rawPayload !== undefined ? { payload: rawPayload } : {}) };
        const enqueued = enqueueInboxEvent(activeDb, {
          eventId: item.eventId,
          dedupeKey: item.dedupeKey,
          sessionKey: item.sessionKey,
          factoryId: item.factoryId,
          source: item.source,
          eventType: item.eventType,
          tier: item.tier,
          payload,
          now: flushedAt,
        });
        if (enqueued.outcome === "enqueued") {
          bus?.emit({
            type: "hub.inbox",
            eventId: enqueued.event.eventId,
            sessionKey: item.sessionKey,
            tier: item.tier,
            status: enqueued.event.status,
          });
        }
      };

      for (const item of l1Feed) {
        lastEmittedAt.set(item.dedupeKey, flushedAt);
        persistInbox(item);
      }
      for (const item of l2Candidates) {
        lastEmittedAt.set(item.dedupeKey, flushedAt);
        const conclusion = item.summary.trim().length > 0 ? item.summary : item.eventType;
        const body = truncateCodePoints(conclusion, L2_MAX_CHARS);
        const cardInput: AppendOutboxCardInput = {
          cardId: item.cardId,
          factoryId: item.factoryId,
          tier: "L2",
          conclusion,
          deliverableRef: item.deliverableRef ?? null,
          bundleId: item.bundleId ?? null,
          body,
          ...(item.options !== undefined ? { options: item.options } : {}),
          now: flushedAt,
        };
        if (validateOutboxInput(cardInput) !== null) continue;
        if (activeDb !== null) {
          persistInbox(item);
          const appended = appendOutboxCard(activeDb, cardInput);
          if (!appended.ok) continue;
          l2Interrupts.push(item);
          bus?.emit({
            type: "hub.outbox",
            seq: appended.card.seq,
            cardId: appended.card.cardId,
            tier: "L2",
            status: "pending",
          });
        } else {
          persistInbox(item);
          l2Interrupts.push(item);
          outboxSeq += 1;
          bus?.emit({
            type: "hub.outbox",
            seq: outboxSeq,
            cardId: item.cardId,
            tier: "L2",
            status: "pending",
          });
        }
      }

      return {
        flushedAt,
        l0Projections,
        l1Feed,
        l2Interrupts,
        suppressedCount,
      };
    },

    pendingCount() {
      return l0Pending.size + l1Pending.size + l2Pending.size;
    },

    stats() {
      return {
        received,
        l0: l0Count,
        l1: l1Count,
        l2: l2Count,
        suppressed,
        coalesced,
        modelCalls: 0,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Single Per-Session Scheduler
// ---------------------------------------------------------------------------

export interface SessionScheduler {
  schedule<T>(sessionKey: string, work: () => Promise<T>): Promise<T>;
  inFlight(): number;
  drain(): Promise<void>;
}

/**
 * Serializes execution within one sessionKey while running distinct sessionKeys in parallel.
 * Errors are isolated per job so a failure never wedges subsequent jobs for that session or others.
 */
export function createSessionScheduler(): SessionScheduler {
  const queues = new Map<string, Promise<void>>();
  let activeCount = 0;

  return {
    schedule<T>(sessionKey: string, work: () => Promise<T>): Promise<T> {
      const previous = queues.get(sessionKey) ?? Promise.resolve();
      let next!: Promise<void>;

      const result = new Promise<T>((resolve, reject) => {
        next = previous.then(async () => {
          activeCount += 1;
          try {
            const value = await work();
            resolve(value);
          } catch (error) {
            reject(error);
          } finally {
            activeCount -= 1;
            if (queues.get(sessionKey) === next) {
              queues.delete(sessionKey);
            }
          }
        });
        queues.set(sessionKey, next);
      });

      return result;
    },

    inFlight() {
      return activeCount;
    },

    async drain() {
      while (queues.size > 0) {
        await Promise.all(Array.from(queues.values()));
      }
    },
  };
}
