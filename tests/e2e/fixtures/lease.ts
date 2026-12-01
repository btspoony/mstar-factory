import type { LeaseDb } from "../../../packages/node/src/workspace/lease.js";

/** Read-side access through the Hub's own module: the e2e tests read what it writes. */
export { listLeases, openLeaseDb } from "../../../packages/node/src/workspace/lease.js";
export type { LeaseDb, LeaseRecord } from "../../../packages/node/src/workspace/lease.js";
export { listMounts } from "../../../packages/node/src/workspace/mount.js";
export type { MountRow } from "../../../packages/node/src/workspace/mount.js";
export type { CellId } from "../../../packages/node/src/domain/index.js";

/** The epoch deadline `releaseLease` itself writes; a row at it reads as released everywhere. */
const RELEASED_AT = "1970-01-01T00:00:00.000Z";

/**
 * Stands in for a TTL that elapsed: the entry's `ttlMs` is a constant 60 s and no input changes it,
 * so waiting is not an option. Pid and epoch stay as the dead Hub wrote them; only the deadline moves.
 */
export function expireAllLeases(db: LeaseDb): void {
  db.connection
    .prepare("UPDATE leases SET expires_at = ? WHERE expires_at > ?")
    .run(RELEASED_AT, new Date().toISOString());
}
