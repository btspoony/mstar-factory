/**
 * Multi-foreman collaboration kernel: alias registry, exchange records, pair aggregation
 * and the strict zero-LLM parser for `<hc from="...">` collaboration envelopes.
 */
import { createHash } from "crypto";
import { randomUUID } from "node:crypto";
import type { LeaseDb } from "@mstar-factory/node";
import { redact } from "./foreman-redact.js";
import type {
  SceneActorAdoptionMode,
  SceneActorRole,
  SceneExchangeKind,
  SceneExchangePairIR,
  SceneExchangeProtocol,
  SceneExchangeRecordIR,
} from "./scene-ir.js";

export interface ActorIdentityInput {
  actorId?: string;
  address?: string;
  alias?: string;
  displayName?: string;
  duty?: string;
  adoptionMode: SceneActorAdoptionMode;
  machineId?: string;
  repoKey?: string;
  cwd?: string;
  role?: SceneActorRole;
  factoryId?: string;
  hcLabelSynced?: boolean;
  now?: number;
  liveAddresses?: readonly string[];
  shellNoise?: boolean;
}

export interface ActorIdentity {
  actorId: string;
  address?: string;
  alias: string;
  displayName?: string;
  duty?: string;
  adoptionMode: SceneActorAdoptionMode;
  machineId?: string;
  repoKey?: string;
  cwd?: string;
  role?: SceneActorRole;
  factoryId?: string;
  hcLabelSynced: boolean;
  updatedAtMs: number;
}

export type ActorIdentityUpsertResult =
  | { ok: true; identity: ActorIdentity; created: boolean }
  | { ok: false; code: "INVALID_INPUT" | "ALIAS_TAKEN" };

export interface ActorExchangeInput {
  id?: string;
  fromActorId: string;
  toActorId: string;
  fromAlias: string;
  toAlias: string;
  protocol: SceneExchangeProtocol;
  kind: SceneExchangeKind;
  summary: string;
  body: string;
  occurredAtMs: number;
  correlationId?: string;
  source: string;
}

export interface ActorExchangeFilter {
  actorId?: string;
  alias?: string;
  limit?: number;
}

export interface ParsedHcEnvelope {
  fromAddr: string;
  fromAliasHint?: string;
  toAddr: string;
  body: string;
  kind: SceneExchangeKind;
  summary: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS actor_identities (
  actor_id        TEXT PRIMARY KEY,
  address         TEXT,
  alias           TEXT NOT NULL UNIQUE,
  display_name    TEXT,
  duty            TEXT,
  adoption_mode   TEXT NOT NULL CHECK (adoption_mode IN ('managed','adopted_external','readonly_external')),
  machine_id      TEXT,
  repo_key        TEXT,
  cwd             TEXT,
  role            TEXT,
  binding_key     TEXT,
  last_address    TEXT,
  factory_id      TEXT,
  hc_label_synced INTEGER NOT NULL DEFAULT 0,
  updated_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS actor_identities_binding ON actor_identities(binding_key);

CREATE TABLE IF NOT EXISTS actor_exchanges (
  exchange_id      TEXT PRIMARY KEY,
  from_actor_id    TEXT NOT NULL,
  to_actor_id      TEXT NOT NULL,
  from_alias       TEXT NOT NULL,
  to_alias         TEXT NOT NULL,
  protocol         TEXT NOT NULL,
  kind             TEXT NOT NULL,
  summary          TEXT NOT NULL,
  body             TEXT NOT NULL,
  correlation_id   TEXT,
  source           TEXT NOT NULL,
  occurred_at_ms   INTEGER NOT NULL,
  dedupe_hash      TEXT NOT NULL UNIQUE
);

CREATE INDEX IF NOT EXISTS actor_exchanges_occurred ON actor_exchanges(occurred_at_ms DESC);
`;

const IDENTITY_COLUMNS =
  "actor_id, address, alias, display_name, duty, adoption_mode, machine_id, repo_key, cwd, role, binding_key, hc_label_synced, updated_at, factory_id";

const EXCHANGE_COLUMNS =
  "exchange_id, from_actor_id, to_actor_id, from_alias, to_alias, protocol, kind, summary, body, correlation_id, source, occurred_at_ms";

const ADOPTION_MODES: readonly SceneActorAdoptionMode[] = ["managed", "adopted_external", "readonly_external"];

const ALIAS_MAX_LENGTH = 32;
const SUMMARY_MAX_LENGTH = 120;
const DEFAULT_EXCHANGE_LIMIT = 100;
const MAX_EXCHANGE_LIMIT = 500;

interface IdentityRow {
  readonly actor_id: string;
  readonly address: string | null;
  readonly alias: string;
  readonly display_name: string | null;
  readonly duty: string | null;
  readonly adoption_mode: SceneActorAdoptionMode;
  readonly machine_id: string | null;
  readonly repo_key: string | null;
  readonly cwd: string | null;
  readonly role: SceneActorRole | null;
  readonly binding_key: string | null;
  readonly hc_label_synced: number;
  readonly updated_at: number;
  readonly factory_id: string | null;
}

interface ExchangeRow {
  readonly exchange_id: string;
  readonly from_actor_id: string;
  readonly to_actor_id: string;
  readonly from_alias: string;
  readonly to_alias: string;
  readonly protocol: SceneExchangeProtocol;
  readonly kind: SceneExchangeKind;
  readonly summary: string;
  readonly body: string;
  readonly correlation_id: string | null;
  readonly source: string;
  readonly occurred_at_ms: number;
}

function toIdentity(row: IdentityRow): ActorIdentity {
  return {
    actorId: row.actor_id,
    ...(row.address !== null ? { address: row.address } : {}),
    alias: row.alias,
    ...(row.display_name !== null ? { displayName: row.display_name } : {}),
    ...(row.duty !== null ? { duty: row.duty } : {}),
    adoptionMode: row.adoption_mode,
    ...(row.machine_id !== null ? { machineId: row.machine_id } : {}),
    ...(row.repo_key !== null ? { repoKey: row.repo_key } : {}),
    ...(row.cwd !== null ? { cwd: row.cwd } : {}),
    ...(row.role !== null ? { role: row.role } : {}),
    ...(row.factory_id !== null ? { factoryId: row.factory_id } : {}),
    hcLabelSynced: row.hc_label_synced !== 0,
    updatedAtMs: row.updated_at,
  };
}

function toExchange(row: ExchangeRow): SceneExchangeRecordIR {
  return {
    id: row.exchange_id,
    fromActorId: row.from_actor_id,
    toActorId: row.to_actor_id,
    fromAlias: row.from_alias,
    toAlias: row.to_alias,
    protocol: row.protocol,
    kind: row.kind,
    summary: row.summary,
    body: row.body,
    occurredAtMs: row.occurred_at_ms,
    ...(row.correlation_id !== null ? { correlationId: row.correlation_id } : {}),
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

export function ensureActorCollabSchema(db: LeaseDb): void {
  db.connection.exec(SCHEMA);
  const columns = db.connection
    .prepare("PRAGMA table_info(actor_identities)")
    .all() as unknown as { readonly name: string }[];
  if (!columns.some((column) => column.name === "factory_id")) {
    db.connection.exec("ALTER TABLE actor_identities ADD COLUMN factory_id TEXT");
  }
}

export function normalizeAlias(raw: string): string {
  const normalized = raw
    .trim()
    .replace(/^@+/, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized.slice(0, ALIAS_MAX_LENGTH);
}

export function deriveActorAlias(input: {
  storedAlias?: string | undefined;
  hcLabelAlias?: string | undefined;
  hcName?: string | undefined;
  where?: string | undefined;
  cwd?: string | undefined;
  address?: string | undefined;
}): string {
  const cwdSegments = input.cwd?.split(/[\\/]+/).filter((segment) => segment.length > 0) ?? [];
  const candidates: readonly (string | undefined)[] = [
    input.storedAlias,
    input.hcLabelAlias,
    input.hcName,
    input.where,
    cwdSegments[cwdSegments.length - 1],
    input.address !== undefined ? (input.address.split("/").pop() ?? input.address) : undefined,
  ];
  for (const candidate of candidates) {
    if (candidate === undefined) continue;
    const alias = normalizeAlias(candidate);
    if (alias.length > 0) return alias;
  }
  return "actor";
}

export function bindingKeyFor(input: {
  repoKey?: string | undefined;
  cwd?: string | undefined;
  role?: string | undefined;
}): string | null {
  const repoKey = input.repoKey?.trim() ?? "";
  const cwd = input.cwd?.trim() ?? "";
  if (repoKey.length === 0 && cwd.length === 0) return null;
  return `${repoKey}|${cwd}|${input.role?.trim() ?? ""}`;
}

function selectIdentityByActorId(db: LeaseDb, actorId: string): ActorIdentity | null {
  const row = db.connection
    .prepare(`SELECT ${IDENTITY_COLUMNS} FROM actor_identities WHERE actor_id = ?`)
    .get(actorId) as unknown as IdentityRow | undefined;
  return row === undefined ? null : toIdentity(row);
}

function selectIdentityByAlias(db: LeaseDb, alias: string): ActorIdentity | null {
  const row = db.connection
    .prepare(`SELECT ${IDENTITY_COLUMNS} FROM actor_identities WHERE alias = ?`)
    .get(alias) as unknown as IdentityRow | undefined;
  return row === undefined ? null : toIdentity(row);
}

function selectIdentityByAddress(db: LeaseDb, address: string): ActorIdentity | null {
  const row = db.connection
    .prepare(
      `SELECT ${IDENTITY_COLUMNS} FROM actor_identities
       WHERE address = ? OR last_address = ?
       ORDER BY CASE WHEN address = ? THEN 0 ELSE 1 END
       LIMIT 1`,
    )
    .get(address, address, address) as unknown as IdentityRow | undefined;
  return row === undefined ? null : toIdentity(row);
}

export function findActorIdentityByAlias(db: LeaseDb, alias: string): ActorIdentity | null {
  const normalized = normalizeAlias(alias);
  if (normalized.length === 0) return null;
  return selectIdentityByAlias(db, normalized);
}

export function findActorIdentityForActor(db: LeaseDb, actorId: string): ActorIdentity | null {
  if (actorId.length === 0) return null;
  const row = db.connection
    .prepare(
      `SELECT ${IDENTITY_COLUMNS} FROM actor_identities
       WHERE actor_id = ? OR address = ? OR last_address = ?
       ORDER BY CASE WHEN actor_id = ? THEN 0 ELSE 1 END
       LIMIT 1`,
    )
    .get(actorId, actorId, actorId, actorId) as unknown as IdentityRow | undefined;
  return row === undefined ? null : toIdentity(row);
}

export function findActorIdentityByBinding(
  db: LeaseDb,
  binding: {
    repoKey?: string | undefined;
    cwd?: string | undefined;
    role?: string | undefined;
    currentAddress?: string | undefined;
    liveAddresses?: readonly string[] | undefined;
  },
): ActorIdentity | null {
  const key = bindingKeyFor(binding);
  if (key === null) return null;
  if (binding.currentAddress === undefined) {
    const row = db.connection
      .prepare(`SELECT ${IDENTITY_COLUMNS} FROM actor_identities WHERE binding_key = ? LIMIT 1`)
      .get(key) as unknown as IdentityRow | undefined;
    return row === undefined ? null : toIdentity(row);
  }
  const rows = db.connection
    .prepare(`SELECT ${IDENTITY_COLUMNS}, last_address FROM actor_identities WHERE binding_key = ?`)
    .all(key) as unknown as readonly (IdentityRow & { readonly last_address: string | null })[];
  for (const row of rows) {
    const identity = toIdentity(row);
    const oldAddresses = [identity.address, identity.actorId, row.last_address].filter(
      (value): value is string => value !== null && value !== undefined && value.length > 0,
    );
    if (oldAddresses.includes(binding.currentAddress)) return identity;
    const liveAddresses = binding.liveAddresses;
    if (liveAddresses !== undefined && !oldAddresses.some((address) => liveAddresses.includes(address))) {
      return identity;
    }
  }
  return null;
}

export function allocateUniqueActorAlias(db: LeaseDb, candidate: string, excludeActorId?: string): string {
  const base = normalizeAlias(candidate);
  let alias = base;
  let suffix = 2;
  while (true) {
    const owner = selectIdentityByAlias(db, alias);
    if (owner === null || owner.actorId === excludeActorId) return alias;
    const tail = `-${suffix}`;
    alias = `${base.slice(0, ALIAS_MAX_LENGTH - tail.length)}${tail}`;
    suffix += 1;
  }
}

export function listActorIdentityRows(db: LeaseDb): readonly ActorIdentity[] {
  const rows = db.connection
    .prepare(`SELECT ${IDENTITY_COLUMNS} FROM actor_identities ORDER BY alias ASC, actor_id ASC`)
    .all() as unknown as readonly IdentityRow[];
  return rows.map(toIdentity);
}

export function setActorIdentityHcLabelSynced(db: LeaseDb, actorId: string, synced: boolean): void {
  db.connection
    .prepare("UPDATE actor_identities SET hc_label_synced = ? WHERE actor_id = ?")
    .run(synced ? 1 : 0, actorId);
}

export function upsertActorIdentityRow(db: LeaseDb, input: ActorIdentityInput): ActorIdentityUpsertResult {
  if (!ADOPTION_MODES.includes(input.adoptionMode)) {
    return { ok: false, code: "INVALID_INPUT" };
  }

  if (input.alias !== undefined) {
    const explicitAlias = normalizeAlias(input.alias);
    if (explicitAlias.length === 0) return { ok: false, code: "INVALID_INPUT" };
  }

  return runImmediate(db, () => {
    const bindingKey = bindingKeyFor({ repoKey: input.repoKey, cwd: input.cwd, role: input.role });
    let existing: ActorIdentity | null = null;
    if (input.actorId !== undefined) {
      existing = selectIdentityByActorId(db, input.actorId);
    }
    if (existing === null && input.address !== undefined) {
      existing = selectIdentityByAddress(db, input.address);
    }
    if (existing === null && bindingKey !== null && input.shellNoise !== true) {
      existing = findActorIdentityByBinding(db, {
        repoKey: input.repoKey,
        cwd: input.cwd,
        role: input.role,
        currentAddress: input.address ?? input.actorId,
        liveAddresses: input.liveAddresses,
      });
    }

    let alias =
      input.alias !== undefined
        ? normalizeAlias(input.alias)
        : deriveActorAlias({
            storedAlias: existing?.alias,
            cwd: input.cwd,
            hcName: input.displayName,
            address: input.address ?? input.actorId,
          });

    const aliasOwner = selectIdentityByAlias(db, alias);
    if (aliasOwner !== null && aliasOwner.actorId !== existing?.actorId) {
      if (input.alias !== undefined) return { ok: false, code: "ALIAS_TAKEN" };
      alias = allocateUniqueActorAlias(db, deriveActorAlias({ address: input.address ?? input.actorId }), existing?.actorId);
    }

    const actorId = existing?.actorId ?? input.actorId ?? input.address;
    if (actorId === undefined || actorId.length === 0) {
      return { ok: false, code: "INVALID_INPUT" };
    }

    const now = input.now ?? Date.now();
    const existingBindingKey =
      existing === null
        ? null
        : ((db.connection
            .prepare("SELECT binding_key FROM actor_identities WHERE actor_id = ?")
            .get(existing.actorId) as { readonly binding_key?: string | null } | undefined)?.binding_key ?? null);
    const effectiveBindingKey = bindingKey ?? existingBindingKey;
    const address = input.address ?? existing?.address ?? null;
    const rawDisplayName = input.displayName ?? existing?.displayName ?? null;
    const displayName = rawDisplayName !== null ? redact(rawDisplayName) : null;
    const rawDuty = input.duty ?? existing?.duty ?? null;
    const duty = rawDuty !== null ? redact(rawDuty) : null;
    const machineId = input.machineId ?? existing?.machineId ?? null;
    const repoKey = input.repoKey ?? existing?.repoKey ?? null;
    const cwd = input.cwd ?? existing?.cwd ?? null;
    const role = input.role ?? existing?.role ?? null;
    const trimmedFactoryId = input.factoryId?.trim();
    const factoryId =
      input.factoryId === undefined
        ? (existing?.factoryId ?? null)
        : trimmedFactoryId !== undefined && trimmedFactoryId.length > 0
          ? trimmedFactoryId
          : null;
    const hcLabelSynced = input.hcLabelSynced ?? existing?.hcLabelSynced ?? false;
    const created = existing === null;

    if (created) {
      db.connection
        .prepare(
          `INSERT INTO actor_identities
             (actor_id, address, alias, display_name, duty, adoption_mode, machine_id, repo_key, cwd, role, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          actorId,
          address,
          alias,
          displayName,
          duty,
          input.adoptionMode,
          machineId,
          repoKey,
          cwd,
          role,
          now,
        );
      db.connection
        .prepare(
          `UPDATE actor_identities
             SET binding_key = ?, hc_label_synced = ?, last_address = ?, factory_id = ?
           WHERE actor_id = ?`,
        )
        .run(
          effectiveBindingKey,
          hcLabelSynced ? 1 : 0,
          input.address ?? input.actorId ?? null,
          factoryId,
          actorId,
        );
    } else {
      db.connection
        .prepare(
          `UPDATE actor_identities
           SET address = ?, alias = ?, display_name = ?, duty = ?, adoption_mode = ?, machine_id = ?,
               repo_key = ?, cwd = ?, role = ?, binding_key = ?
           WHERE actor_id = ?`,
        )
        .run(
          address,
          alias,
          displayName,
          duty,
          input.adoptionMode,
          machineId,
          repoKey,
          cwd,
          role,
          effectiveBindingKey,
          actorId,
        );
      db.connection
        .prepare(
          `UPDATE actor_identities
           SET last_address = COALESCE(?, last_address), hc_label_synced = ?, updated_at = ?, factory_id = ?
           WHERE actor_id = ?`,
        )
        .run(input.address ?? null, hcLabelSynced ? 1 : 0, now, factoryId, actorId);
    }

    const persisted = selectIdentityByActorId(db, actorId);
    if (persisted === null) {
      throw new Error(`actor_identities: failed to read back actor ${actorId}`);
    }
    return { ok: true, identity: persisted, created };
  });
}

export function normalizeExchangeBody(body: string): string {
  return body.replace(/\s+/g, " ").trim();
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function exchangeDedupeHash(toAddr: string, fromAddr: string, body: string): string {
  const normalizedBodyHash = sha256Hex(normalizeExchangeBody(body));
  return sha256Hex(`to_addr\u0000from_addr\u0000${normalizedBodyHash}`);
}

export function recordActorExchange(
  db: LeaseDb,
  input: ActorExchangeInput,
): { record: SceneExchangeRecordIR; inserted: boolean } {
  const body = redact(input.body);
  const summary = redact(input.summary);
  const dedupeHash = exchangeDedupeHash(input.toActorId, input.fromActorId, body);

  return runImmediate(db, () => {
    const existingRow = db.connection
      .prepare(`SELECT ${EXCHANGE_COLUMNS} FROM actor_exchanges WHERE dedupe_hash = ?`)
      .get(dedupeHash) as unknown as ExchangeRow | undefined;
    if (existingRow !== undefined) {
      return { record: toExchange(existingRow), inserted: false };
    }

    const exchangeId = input.id ?? randomUUID();
    db.connection
      .prepare(
        `INSERT INTO actor_exchanges
           (exchange_id, from_actor_id, to_actor_id, from_alias, to_alias, protocol, kind, summary, body,
            source, dedupe_hash, occurred_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      )
      .run(
        exchangeId,
        input.fromActorId,
        input.toActorId,
        input.fromAlias,
        input.toAlias,
        input.protocol,
        input.kind,
        summary,
        body,
        input.source,
        dedupeHash,
      );
    db.connection
      .prepare("UPDATE actor_exchanges SET occurred_at_ms = ?, correlation_id = ? WHERE exchange_id = ?")
      .run(input.occurredAtMs, input.correlationId ?? null, exchangeId);

    const row = db.connection
      .prepare(`SELECT ${EXCHANGE_COLUMNS} FROM actor_exchanges WHERE exchange_id = ?`)
      .get(exchangeId) as unknown as ExchangeRow | undefined;
    if (row === undefined) {
      throw new Error(`actor_exchanges: failed to read back exchange ${exchangeId}`);
    }
    return { record: toExchange(row), inserted: true };
  });
}

export function listActorExchangeRows(
  db: LeaseDb,
  filter: ActorExchangeFilter = {},
): readonly SceneExchangeRecordIR[] {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.actorId !== undefined) {
    clauses.push("(from_actor_id = ? OR to_actor_id = ?)");
    params.push(filter.actorId, filter.actorId);
  }
  if (filter.alias !== undefined) {
    const alias = normalizeAlias(filter.alias);
    if (alias.length === 0) return [];
    clauses.push("(from_alias = ? OR to_alias = ?)");
    params.push(alias, alias);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rawLimit = filter.limit ?? DEFAULT_EXCHANGE_LIMIT;
  const limit = Math.max(1, Math.min(MAX_EXCHANGE_LIMIT, Math.floor(rawLimit)));
  const rows = db.connection
    .prepare(
      `SELECT ${EXCHANGE_COLUMNS} FROM actor_exchanges ${where}
       ORDER BY occurred_at_ms DESC, exchange_id DESC
       LIMIT ?`,
    )
    .all(...params, limit) as unknown as readonly ExchangeRow[];
  return rows.map(toExchange);
}

function defaultActorMachine(actorId: string): string {
  const slash = actorId.indexOf("/");
  return slash > 0 ? actorId.slice(0, slash) : "local";
}

export function aggregateExchangePairs(
  records: readonly SceneExchangeRecordIR[],
  actorMachine?: (actorId: string) => string,
): readonly SceneExchangePairIR[] {
  const machineOf = actorMachine ?? defaultActorMachine;
  const groups = new Map<
    string,
    {
      readonly actorAId: string;
      readonly actorBId: string;
      count: number;
      sawAToB: boolean;
      sawBToA: boolean;
      latest: SceneExchangeRecordIR;
    }
  >();

  for (const record of records) {
    const [actorAId, actorBId] =
      record.fromActorId <= record.toActorId
        ? [record.fromActorId, record.toActorId]
        : [record.toActorId, record.fromActorId];
    const pairKey = `${actorAId}|${actorBId}`;
    const group = groups.get(pairKey);
    if (group === undefined) {
      groups.set(pairKey, {
        actorAId,
        actorBId,
        count: 1,
        sawAToB: record.fromActorId === actorAId && record.toActorId === actorBId,
        sawBToA: record.fromActorId === actorBId && record.toActorId === actorAId,
        latest: record,
      });
      continue;
    }
    group.count += 1;
    if (record.fromActorId === actorAId && record.toActorId === actorBId) group.sawAToB = true;
    if (record.fromActorId === actorBId && record.toActorId === actorAId) group.sawBToA = true;
    if (record.occurredAtMs >= group.latest.occurredAtMs) group.latest = record;
  }

  const pairs: SceneExchangePairIR[] = [];
  for (const [pairKey, group] of groups) {
    const latest = group.latest;
    const latestDirection: "a_to_b" | "b_to_a" =
      latest.fromActorId === group.actorAId && latest.toActorId === group.actorBId ? "a_to_b" : "b_to_a";
    pairs.push({
      pairKey,
      actorAId: group.actorAId,
      actorBId: group.actorBId,
      count: group.count,
      bidirectional: group.sawAToB && group.sawBToA,
      latestDirection,
      latestAtMs: latest.occurredAtMs,
      latestKind: latest.kind,
      latestSummary: latest.summary,
      crossSpace: machineOf(group.actorAId) !== machineOf(group.actorBId),
    });
  }
  pairs.sort((a, b) =>
    a.latestAtMs !== b.latestAtMs
      ? b.latestAtMs - a.latestAtMs
      : a.pairKey < b.pairKey
        ? -1
        : a.pairKey > b.pairKey
          ? 1
          : 0,
  );
  return pairs;
}

const KIND_PATTERNS: readonly { readonly kind: SceneExchangeKind; readonly pattern: RegExp }[] = [
  {
    kind: "verdict",
    pattern: /pass(ed)?|fail(ed)?|approv(e|ed)|verdict|merge-ready|sign-off|通过|结论|核验/i,
  },
  { kind: "question", pattern: /\?|？|confirm|是否|能否|请确认|吗/i },
  { kind: "task", pattern: /task|todo|please|assign|dispatch|fix|implement|请|任务|派活|修复|实现/i },
  { kind: "report", pattern: /report|done|completed|merged|pr #|cp-|status|报告|完成|已合入|进展/i },
  { kind: "memo", pattern: /memo|note|remember|record|备忘|记录|备注/i },
];

export function classifyExchangeKind(body: string): SceneExchangeKind {
  for (const entry of KIND_PATTERNS) {
    if (entry.pattern.test(body)) return entry.kind;
  }
  return "sync";
}

export function summarizeExchange(body: string): string {
  const firstLine = body.trim().split(/\r?\n/, 1)[0] ?? "";
  const collapsed = firstLine.replace(/\s+/g, " ").trim();
  return Array.from(collapsed).slice(0, SUMMARY_MAX_LENGTH).join("");
}

const HC_FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const HC_FROM = /^((?:[a-z0-9_-]+\/)?t[0-9a-z]+)(?:\s+([^"]+))?$/;

interface ParsedOpenTag {
  readonly attrs: ReadonlyMap<string, string>;
  readonly bodyStart: string;
}

function parseOpenTag(line: string): ParsedOpenTag | null {
  if (!line.startsWith("<hc ")) return null;
  const gt = line.indexOf(">");
  if (gt < 0) return null;
  const content = line.slice(3, gt);
  const attrs = new Map<string, string>();
  let pos = 0;
  while (pos < content.length) {
    while (pos < content.length && /\s/.test(content[pos] ?? "")) pos += 1;
    if (pos >= content.length) break;
    const keyMatch = /^([A-Za-z_][A-Za-z0-9_.-]*)="/.exec(content.slice(pos));
    if (keyMatch === null) return null;
    const key = keyMatch[1] ?? "";
    if (attrs.has(key)) return null;
    pos += keyMatch[0].length;
    const closingQuote = content.indexOf('"', pos);
    if (closingQuote < 0) return null;
    const value = content.slice(pos, closingQuote);
    pos = closingQuote + 1;
    if (pos < content.length && !/\s/.test(content[pos] ?? "")) return null;
    attrs.set(key, value);
  }
  for (const key of attrs.keys()) {
    if (key !== "from" && key !== "reach") return null;
  }
  return { attrs, bodyStart: line.slice(gt + 1) };
}

export function parseHcEnvelopes(
  text: string,
  options: { toAddr: string; redact?: (value: string) => string },
): readonly ParsedHcEnvelope[] {
  const redactFn = options.redact ?? redact;
  const lines = text.split(/\r?\n/);
  const envelopes: ParsedHcEnvelope[] = [];

  let fenceChar: string | null = null;
  let fenceLength = 0;
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    index += 1;

    if (fenceChar === null) {
      const fence = HC_FENCE_OPEN.exec(line);
      if (fence !== null) {
        const run = fence[1] ?? "";
        fenceChar = run.charAt(0);
        fenceLength = run.length;
        continue;
      }
    } else {
      const fence = HC_FENCE_OPEN.exec(line);
      const run = fence?.[1] ?? "";
      if (fence !== null && run.charAt(0) === fenceChar && run.length >= fenceLength) {
        fenceChar = null;
        fenceLength = 0;
      }
      continue;
    }

    const open = parseOpenTag(line);
    if (open === null) continue;

    const fromAttr = open.attrs.get("from");
    if (fromAttr === undefined) continue;
    const fromMatch = HC_FROM.exec(fromAttr);
    if (fromMatch === null) continue;
    const fromAddr = fromMatch[1] ?? "";
    const fromAliasHint = fromMatch[2]?.trim();

    const reach = open.attrs.get("reach");
    if (reach !== undefined) {
      if (reach.trim().length === 0 || /[\u0000-\u001f\u007f]/.test(reach)) continue;
    }

    if (fromAddr === options.toAddr) continue;

    const singleLine = /^([\s\S]*?)<\/hc>\s*$/.exec(open.bodyStart);
    let rawBody: string | null = singleLine !== null ? (singleLine[1] ?? "") : null;
    if (rawBody === null) {
      const parts: string[] = [open.bodyStart];
      let closed = false;
      while (index < lines.length) {
        const nextLine = lines[index] ?? "";
        if (nextLine.startsWith("<hc ") || HC_FENCE_OPEN.test(nextLine)) break;
        index += 1;
        const closeAtEnd = /^([\s\S]*?)<\/hc>\s*$/.exec(nextLine);
        if (closeAtEnd !== null) {
          parts.push(closeAtEnd[1] ?? "");
          closed = true;
          break;
        }
        parts.push(nextLine);
      }
      if (!closed) continue;
      rawBody = parts.join("\n");
    }

    const body = redactFn(rawBody).trim();
    if (body.length === 0) continue;

    envelopes.push({
      fromAddr,
      ...(fromAliasHint !== undefined && fromAliasHint.length > 0 ? { fromAliasHint } : {}),
      toAddr: options.toAddr,
      body,
      kind: classifyExchangeKind(body),
      summary: summarizeExchange(body),
    });
  }

  return envelopes;
}
