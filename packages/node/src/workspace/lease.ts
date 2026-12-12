import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { err, ok, type CellId, type FactoryId, type Result } from "../domain/index.ts";
import { FACTORY_REGISTRY_SCHEMA, migrateFactoryRegistry } from "./factory-registry.ts";
import { FOREMAN_ARCHIVE_SCHEMA, migrateForemanArchive } from "./foreman-archive.ts";
import type { StoreConnection, StoreOpener } from "./store-contract.ts";

/** Opaque handle over the `hub-state.sqlite` file; the Hub is its only writer. */
export interface LeaseDb {
  readonly path: string;
  /** Shared connection so the mount registry (Task 3) writes the same file. */
  readonly connection: StoreConnection;
  close(): void;
}

export type LeaseKind = "slot" | "port_slice";

export interface LeaseRecord {
  readonly leaseId: string;
  readonly kind: LeaseKind;
  readonly factoryId: FactoryId;
  readonly cellId: CellId;
  readonly pid: number;
  readonly epoch: number;
  readonly basePort: number | null;
  readonly portCount: number | null;
  readonly expiresAt: string;
  readonly lastHeartbeat: string;
}

export type AcquireLeaseRequest =
  | {
      readonly kind: "slot";
      readonly factoryId: FactoryId;
      readonly cellId: CellId;
      readonly pid: number;
      readonly slotCap: number;
      readonly ttlMs: number;
    }
  | {
      readonly kind: "port_slice";
      readonly factoryId: FactoryId;
      readonly cellId: CellId;
      readonly pid: number;
      readonly basePort: number;
      readonly portCount: number;
      readonly ttlMs: number;
    };

/**
 * The store returns `Record<string, unknown>`. These row shapes are fixed by this module's
 * own SQL, so each read is asserted once and every field use stays typed.
 */
interface LeaseRow {
  readonly lease_id: string;
  readonly kind: LeaseKind;
  readonly factory_id: string;
  readonly cell_id: string;
  readonly pid: number;
  readonly epoch: number;
  readonly base_port: number | null;
  readonly port_count: number | null;
  readonly expires_at: string;
  readonly last_heartbeat: string;
}

interface CountRow {
  readonly live: number;
}

interface NextEpochRow {
  readonly next: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS leases (
  lease_id       TEXT PRIMARY KEY,
  kind           TEXT NOT NULL CHECK (kind IN ('slot', 'port_slice')),
  factory_id     TEXT NOT NULL,
  cell_id        TEXT NOT NULL,
  pid            INTEGER NOT NULL,
  epoch          INTEGER NOT NULL,
  base_port      INTEGER,
  port_count     INTEGER,
  expires_at     TEXT NOT NULL,
  last_heartbeat TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mounts (
  factory_id     TEXT NOT NULL,
  repo_path      TEXT NOT NULL,
  worktree_root  TEXT NOT NULL,
  declared_paths TEXT NOT NULL
);
-- One row per (factory, repository), so two writers cannot both append the same mount.
CREATE UNIQUE INDEX IF NOT EXISTS mounts_unique_factory_repo ON mounts (factory_id, repo_path);

-- A-24 lifetime: which landing attempt holds a cell's mount, and whether a factory registered it
-- durably. The attempt id is the ownership token: only the attempt that wrote a hold may release
-- it, so a losing concurrent attempt for the same cell cannot strip the winner's hold.
CREATE TABLE IF NOT EXISTS mount_holds (
  factory_id TEXT NOT NULL,
  repo_path  TEXT NOT NULL,
  cell_id    TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  PRIMARY KEY (factory_id, repo_path, cell_id)
);
-- Superseded by mount_holds (holds are transient teardown state, meaningless across an upgrade).
DROP TABLE IF EXISTS mount_uses;
CREATE TABLE IF NOT EXISTS mount_claims (
  factory_id TEXT NOT NULL,
  repo_path  TEXT NOT NULL,
  PRIMARY KEY (factory_id, repo_path)
);
`;

const COLUMNS =
  "lease_id, kind, factory_id, cell_id, pid, epoch, base_port, port_count, expires_at, last_heartbeat";

const MAX_PORT = 65_535;

/** Any instant in the past marks a row released; live rows always have a future deadline. */
const RELEASED_AT = "1970-01-01T00:00:00.000Z";

const BUSY_TIMEOUT_MS = 5_000;

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

/** A contender waits rather than throwing: `SQLITE_BUSY`/`SQLITE_LOCKED` become a refusal. */
function isBusy(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null || !("errcode" in cause)) return false;
  const errcode = cause.errcode;
  return typeof errcode === "number" && (errcode === SQLITE_BUSY || errcode === SQLITE_LOCKED);
}

/** Creates `<stateDir>/hub-state.sqlite` (and every module's tables) when absent. */
export async function openLeaseDb(stateDir: string, open: StoreOpener): Promise<LeaseDb> {
  await mkdir(stateDir, { recursive: true });
  const path = join(stateDir, "hub-state.sqlite");
  const connection = open(path);
  connection.exec("PRAGMA journal_mode = WAL");
  connection.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  connection.exec(SCHEMA);
  const db: LeaseDb = { path, connection, close: () => connection.close() };
  connection.exec(FACTORY_REGISTRY_SCHEMA);
  try {
    // After the create: a registry that predates `seq` exists already, so the create was a no-op.
    migrateFactoryRegistry(db);
  } catch (cause) {
    // The caller gets no handle, so it cannot close this connection itself.
    connection.close();
    throw cause;
  }
  connection.exec(FOREMAN_ARCHIVE_SCHEMA);
  try {
    // After the create: a pre-`human` Archive exists already, so the create was a no-op.
    migrateForemanArchive(db);
  } catch (cause) {
    connection.close();
    throw cause;
  }
  return db;
}

function toRecord(row: LeaseRow): LeaseRecord {
  return {
    leaseId: row.lease_id,
    kind: row.kind,
    factoryId: row.factory_id as FactoryId,
    cellId: row.cell_id as CellId,
    pid: row.pid,
    epoch: row.epoch,
    basePort: row.base_port,
    portCount: row.port_count,
    expiresAt: row.expires_at,
    lastHeartbeat: row.last_heartbeat,
  };
}

/** Returns the offending field, or `undefined` when the request is usable. */
function invalidField(req: AcquireLeaseRequest): string | undefined {
  // ISO-8601 has millisecond precision: a fractional TTL can round down to the grant
  // instant, making a "successful" lease already expired. Only whole milliseconds qualify.
  if (!Number.isInteger(req.ttlMs) || req.ttlMs < 1) return "ttlMs";
  if (req.kind === "slot") {
    return Number.isInteger(req.slotCap) && req.slotCap >= 0 ? undefined : "slotCap";
  }
  if (!Number.isInteger(req.basePort) || req.basePort < 1 || req.basePort > MAX_PORT) {
    return "basePort";
  }
  if (!Number.isInteger(req.portCount) || req.portCount < 1) return "portCount";
  // A slice past the last port would never be granted, so it is refused before the write.
  return req.basePort + req.portCount - 1 > MAX_PORT ? "portCount" : undefined;
}

export function acquireLease(db: LeaseDb, req: AcquireLeaseRequest): Result<LeaseRecord> {
  const field = invalidField(req);
  if (field !== undefined) {
    return err("LEASE_REFUSED", `invalid ${field}`, { reason: "invalid_request", field });
  }

  const leaseId = randomUUID();

  // One IMMEDIATE transaction: liveness check, epoch read and INSERT commit together,
  // so two acquires for the last slot cannot both succeed and a throw leaves no row.
  try {
    db.connection.exec("BEGIN IMMEDIATE");
  } catch (cause) {
    if (isBusy(cause)) {
      return err("LEASE_REFUSED", "lease store is busy", {
        reason: req.kind === "slot" ? "waiting_global_slot" : "waiting_port_slice",
        busy: true,
      });
    }
    throw cause;
  }

  try {
    // The TTL clock starts at the grant, not at the call: a lease that waited for the
    // write lock must still have its whole deadline ahead of it.
    const grantedAt = Date.now();
    const lastHeartbeat = new Date(grantedAt).toISOString();
    const expiresAt = new Date(grantedAt + req.ttlMs).toISOString();

    const liveRow = (
      req.kind === "slot"
        ? db.connection
            .prepare("SELECT COUNT(*) AS live FROM leases WHERE kind = 'slot' AND expires_at > ?")
            .get(lastHeartbeat)
        : db.connection
            .prepare(
              `SELECT COUNT(*) AS live FROM leases
               WHERE kind = 'port_slice' AND expires_at > ?
                 AND base_port < ? AND base_port + port_count > ?`,
            )
            .get(lastHeartbeat, req.basePort + req.portCount, req.basePort)
    ) as unknown as CountRow;
    const live = liveRow.live;

    if (req.kind === "slot" && live >= req.slotCap) {
      db.connection.exec("ROLLBACK");
      return err("LEASE_REFUSED", "no free slot", { reason: "waiting_global_slot" });
    }
    if (req.kind === "port_slice" && live > 0) {
      db.connection.exec("ROLLBACK");
      return err("LEASE_REFUSED", "port slice is taken", { reason: "waiting_port_slice" });
    }

    const epochRow = db.connection
      .prepare("SELECT COALESCE(MAX(epoch), 0) + 1 AS next FROM leases")
      .get() as unknown as NextEpochRow;
    const epoch = epochRow.next;

    // A lease that is not strictly future at commit time is dead on arrival: refuse it
    // rather than hand back a success another caller can immediately take.
    if (grantedAt + req.ttlMs <= Date.now()) {
      db.connection.exec("ROLLBACK");
      return err("LEASE_REFUSED", "lease expired before it could be granted", {
        reason: "invalid_request",
        field: "ttlMs",
      });
    }

    db.connection
      .prepare(`INSERT INTO leases (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        leaseId,
        req.kind,
        req.factoryId,
        req.cellId,
        req.pid,
        epoch,
        req.kind === "port_slice" ? req.basePort : null,
        req.kind === "port_slice" ? req.portCount : null,
        expiresAt,
        lastHeartbeat,
      );
    db.connection.exec("COMMIT");

    // COMMIT can outlast a tiny TTL, so the contract is checked at the moment of return:
    // a row that is no longer live is expired in place and refused, never returned as success.
    const committedAt = Date.now();
    if (Date.parse(expiresAt) <= committedAt) {
      db.connection.prepare("UPDATE leases SET expires_at = ? WHERE lease_id = ?").run(RELEASED_AT, leaseId);
      return err("LEASE_REFUSED", "lease expired before it could be returned", {
        reason: "invalid_request",
        field: "ttlMs",
      });
    }

    return ok({
      leaseId,
      kind: req.kind,
      factoryId: req.factoryId,
      cellId: req.cellId,
      pid: req.pid,
      epoch,
      basePort: req.kind === "port_slice" ? req.basePort : null,
      portCount: req.kind === "port_slice" ? req.portCount : null,
      expiresAt,
      lastHeartbeat,
    });
  } catch (cause) {
    if (db.connection.isTransaction) db.connection.exec("ROLLBACK");
    throw cause;
  }
}

/**
 * Shortcut: release expires the row instead of deleting it, so `MAX(epoch) + 1` never
 * reuses a value and released ids read as absent. Dead rows need a cleanup pass once
 * the Hub runs long enough to care.
 */
export function releaseLease(db: LeaseDb, leaseId: string): Result<void> {
  const { changes } = db.connection
    .prepare("UPDATE leases SET expires_at = ? WHERE lease_id = ? AND expires_at > ?")
    .run(RELEASED_AT, leaseId, new Date().toISOString());
  if (Number(changes) === 0) return err("NOT_FOUND", "lease not found", { leaseId });
  return ok(undefined);
}

/**
 * How much of a reservation must remain for READY to be published. A lease that merely has
 * `expires_at > now` can cross its deadline between the read and the commit; requiring a margin
 * keeps a cell from becoming READY on capacity that is about to be free.
 */
export const READY_LEASE_MARGIN_MS = 1_000;

/** `expires_at - now >= margin`; the admission test, expressed on the record's own deadline. */
function remainsAtLeast(expiresAt: string, nowMs: number, marginMs: number): boolean {
  return Date.parse(expiresAt) - nowMs >= marginMs;
}

/**
 * A-23: whether the cell still holds every one of its reservations with the READY margin, judged
 * in a single read transaction so a slot and a port slice cannot be found live one after the
 * other. The clock is re-read after COMMIT: the window between the read and the commit must not
 * be able to publish READY on a reservation that lapsed while it was being proven.
 */
export function leasesHeldBy(
  db: LeaseDb,
  cellIdValue: CellId,
  leases: readonly LeaseRecord[],
  marginMs: number = READY_LEASE_MARGIN_MS,
): Result<boolean> {
  try {
    db.connection.exec("BEGIN");
  } catch (cause) {
    return err("LANDING_FAILED", "lease store is busy", { reason: "lease_store_busy", cause: String(cause) });
  }
  try {
    for (const lease of leases) {
      // Read the deadline, not a precomputed boolean: the margin is judged against the same
      // instant for every row, and re-judged after the commit below.
      const row = db.connection
        .prepare("SELECT cell_id, epoch, expires_at FROM leases WHERE lease_id = ?")
        .get(lease.leaseId) as unknown as
        | { readonly cell_id: string; readonly epoch: number; readonly expires_at: string }
        | undefined;
      const nowMs = Date.now();
      if (
        row === undefined ||
        row.cell_id !== cellIdValue ||
        row.epoch !== lease.epoch ||
        !remainsAtLeast(row.expires_at, nowMs, marginMs)
      ) {
        db.connection.exec("COMMIT");
        return ok(false);
      }
    }
    db.connection.exec("COMMIT");
    // The commit itself takes time: re-assert the margin against the post-commit clock, so a
    // reservation cannot expire inside the proving window and still admit the cell.
    for (const lease of leases) {
      if (Date.parse(lease.expiresAt) - Date.now() < marginMs) return ok(false);
    }
    return ok(true);
  } catch (cause) {
    if (db.connection.isTransaction) db.connection.exec("ROLLBACK");
    return err("LANDING_FAILED", "lease store read failed", { reason: "lease_store_busy", cause: String(cause) });
  }
}

export function readLease(db: LeaseDb, leaseId: string): Result<LeaseRecord | undefined> {
  const row = db.connection
    .prepare(`SELECT ${COLUMNS} FROM leases WHERE lease_id = ? AND expires_at > ?`)
    .get(leaseId, new Date().toISOString()) as unknown as LeaseRow | undefined;
  return ok(row === undefined ? undefined : toRecord(row));
}

export function listLeases(db: LeaseDb, cellId: CellId): readonly LeaseRecord[] {
  const rows = db.connection
    .prepare(`SELECT ${COLUMNS} FROM leases WHERE cell_id = ? AND expires_at > ? ORDER BY epoch`)
    .all(cellId, new Date().toISOString()) as unknown as LeaseRow[];
  return rows.map(toRecord);
}
