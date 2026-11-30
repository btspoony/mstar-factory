import {
  err,
  ok,
  transition,
  type Cell,
  type DomainError,
  type Result,
} from "../domain/index.js";
import { randomUUID } from "node:crypto";
import { assertHarnessIgnored, writeCharter } from "./charter.js";
import { provision, type SetupEvidence } from "./install.js";
import {
  acquireLease,
  leasesHeldBy,
  releaseLease,
  type LeaseDb,
  type LeaseRecord,
} from "./lease.js";
import { holdMount, releaseMount, type MountRow } from "./mount.js";
import {
  cleanWorktreeResidue,
  createWorktree,
  residueAt,
  type PathIdentity,
  type WorktreeHandle,
} from "./worktree.js";

export interface LandInput {
  readonly db: LeaseDb;
  /** Must be `QUEUED`; the `leaseGranted` transition enforces it. */
  readonly cell: Cell;
  readonly charterText: string;
  readonly slotCap: number;
  readonly ttlMs: number;
  /** Omit to land without a port-slice lease. */
  readonly basePort?: number;
  readonly portCount?: number;
  /**
   * Test seam for the reservation race: runs after the leases are taken and before the READY
   * transition, so a fixture can expire them the way a slow setup does. Never set in production.
   */
  readonly beforeReady?: () => void;
  /** Isolated pnpm store and cache for the install step; absence inherits the host's. */
  readonly storeDir?: string;
  readonly cacheDir?: string;
}

export interface CellHandle {
  readonly cell: Cell;
  readonly mount: MountRow;
  readonly leases: readonly LeaseRecord[];
  readonly worktree: WorktreeHandle;
  readonly charterPath: string;
  readonly setup: SetupEvidence;
  /** Whether a teardown is running right now; two concurrent callers must see one unwinding. */
  teardownInFlight(): boolean;
  /**
   * Reverse of the landing sequence, reservations last: the worktree and the mount hold always
   * go before the slot and port slice, so a worktree that survives keeps them for a retry.
   */
  destroy(): Promise<Result<void>>;
}

/** One inverse step: `undefined` reversed it, a string names what it could not undo. */
type Inverse = () => Promise<string | undefined>;

/** A synchronous step that throws is the same refusal every other step returns. */
function contained<T>(step: () => Result<T>): Result<T> {
  try {
    return step();
  } catch (cause) {
    return err("LANDING_FAILED", "landing step threw", {
      reason: "step_threw",
      cause: String(cause),
    });
  }
}

/** The async half of `contained`: a rejected step never escapes the undo stack. */
async function containedAsync<T>(step: () => Promise<Result<T>>): Promise<Result<T>> {
  try {
    return await step();
  } catch (cause) {
    return err("LANDING_FAILED", "landing step threw", {
      reason: "step_threw",
      cause: String(cause),
    });
  }
}

/** The cell keeps the cause's reason, and the exit code when the cause carried one. */
function failureReasonOf(cause: DomainError): string {
  const reason = String(cause.details["reason"] ?? cause.code);
  const exitCode = cause.details["exitCode"];
  return typeof exitCode === "number" ? `${reason} (exit ${exitCode})` : reason;
}

/**
 * Reverse order. The first step that cannot be reversed ends the unwind: releasing a slot or a
 * port while its worktree survives would let another cell take that reservation.
 */
async function unwind(inverses: Inverse[]): Promise<string | undefined> {
  while (inverses.length > 0) {
    const inverse = inverses[inverses.length - 1] as Inverse;
    let failure: string | undefined;
    try {
      failure = await inverse();
    } catch (cause) {
      failure = String(cause);
    }
    if (failure !== undefined) return failure;
    // Completed steps leave the stack: a teardown that later fails must be retryable, and a
    // repeated destroy must not try to remove what is already gone.
    inverses.pop();
  }
  return undefined;
}

/** Cleanup of a failed landing that could not finish; `retry()` resumes from the stuck step. */
export interface FailedLanding {
  readonly error: DomainError;
  readonly cell: Cell;
  /**
   * Clears debris this process cannot prove it created, at the cell's own A-24 path. Explicit and
   * destructive, and absent unless this attempt reached the worktree step — a failure before that
   * never owned the path and must not be able to delete a live cell's checkout.
   */
  clearResidue?: () => Promise<Result<void>>;
  /** Reverses what is still outstanding. Refuses while the debris stands. */
  retry(): Promise<Result<void>>;
}

/** A landing result; `failedLanding` accompanies a failure whose cleanup could not finish. */
export type LandResult =
  | { readonly ok: true; readonly value: CellHandle }
  | { readonly ok: false; readonly error: DomainError; readonly failedLanding: FailedLanding };
export async function landCell(
  input: LandInput,
): Promise<LandResult> {
  const { db, cell } = input;
  const attemptId = randomUUID();
  const inverses: Inverse[] = [];
  let current = cell;

  /**
   * One unwind at a time. Two concurrent `destroy()`/`retry()` calls would otherwise each run
   * the top inverse and each pop, retiring an entry whose success was never observed.
   */
  let inFlight: Promise<string | undefined> | undefined;
  let settled = false;
  const drain = (): Promise<string | undefined> => {
    // A landing already fully reversed has nothing to retry: a repeat call must report that
    // truthfully instead of running an empty unwind (or re-running a half-finished one).
    if (settled) return Promise.resolve(undefined);
    if (inFlight === undefined) {
      inFlight = unwind(inverses).then((failure) => {
        if (failure === undefined) settled = true;
        return failure;
      }).finally(() => {
        inFlight = undefined;
      });
    }
    return inFlight;
  };

  /** Reverses what is still outstanding; a completed retry leaves nothing to do. */
  const retry = async (): Promise<Result<void>> => {
    const stuck = await drain();
    return stuck === undefined
      ? ok(undefined)
      : err("LANDING_FAILED", "cleanup is still incomplete", { reason: "cleanup_incomplete", failure: stuck });
  };

  /** Whether this attempt reached the worktree step, i.e. may own debris at the cell path. */
  let reachedWorktree = false;
  /** The directory this attempt created, captured once the add succeeded. */
  let createdIdentity: PathIdentity | undefined;
  /** The operator callback is one-shot: a settled failure must not delete a later re-land. */
  let residueCleared = false;

  /**
   * Reverses what was completed and keeps the original error. When an inverse cannot finish, the
   * surviving stack goes into `details.cleanup` so the caller can finish it instead of stranding
   * the reservations; the error is still the whole answer, so `Result` keeps its single shape.
   */
  const cancel = async (error: DomainError): Promise<Result<CellHandle>> => {
    const rollback = await drain();
    if (rollback === undefined) return { ok: false, error };
    return {
      ok: false,
      error: {
        ...error,
        details: { ...error.details, rollback, cleanup: { retry: "landCell(...).failedLanding" } },
      },
    };
  };

  /** Test observability: whether a teardown is currently running on this landing. */
  const teardownInFlight = (): boolean => inFlight !== undefined;

  /** Every `return finishCancel(...)` hands back the resumable companion when cleanup was stuck. */
  const finishCancel = async (error: DomainError): Promise<LandResult> => {
    const settled = await cancel(error);
    if (settled.ok) return settled;
    return {
      ...settled,
      failedLanding: {
        error,
        cell: current,
        retry,
        // Only an attempt that reached the worktree step may clear that path: an attempt refused
        // earlier (a same-cell mount conflict, a refused lease) never owned anything there, and
        // its callback would delete the live winner's checkout. Omitted, not undefined.
        ...(reachedWorktree === false
          ? {}
          : {
              clearResidue: async () => {
                if (residueCleared) {
                  return err("LANDING_FAILED", "residue cleanup already ran for this attempt", {
                    reason: "residue_already_cleared",
                  });
                }
                residueCleared = true;
                return cleanWorktreeResidue({
                  repo: cell.repoPath,
                  factoryId: cell.factoryId,
                  cellId: cell.id,
                  ...(createdIdentity === undefined ? {} : { expect: createdIdentity }),
                });
              },
            }),
      },
    };
  };

  /** A-14: any step after the leases leaves the cell `CELL_SETUP_FAILED`, rollback included. */
  const setupFailed = (cause: DomainError): DomainError => {
    const next = transition(current, { type: "setupFailed", reason: failureReasonOf(cause) });
    return {
      code: "LANDING_FAILED",
      message: cause.message,
      details: { ...cause.details, cell: next.ok ? next.value : current },
    };
  };

  const leaseInverse = (leaseId: string): Inverse => async () => {
    const released = contained(() => releaseLease(db, leaseId));
    // NOT_FOUND means the lease is already gone, which is what the rollback wanted.
    return released.ok || released.error.code === "NOT_FOUND"
      ? undefined
      : `release ${leaseId}: ${released.error.message}`;
  };

  // 1 — slot
  const slot = contained(() =>
    acquireLease(db, {
      kind: "slot",
      factoryId: cell.factoryId,
      cellId: cell.id,
      pid: process.pid,
      slotCap: input.slotCap,
      ttlMs: input.ttlMs,
    }),
  );
  if (!slot.ok) return finishCancel(slot.error);
  inverses.push(leaseInverse(slot.value.leaseId));
  const leases: LeaseRecord[] = [slot.value];

  // 2 — port slice
  const { basePort } = input;
  if (basePort !== undefined) {
    // A basePort without a portCount is not a slice; the lease layer is the one that refuses it.
    const slice = contained(() =>
      acquireLease(db, {
        kind: "port_slice",
        factoryId: cell.factoryId,
        cellId: cell.id,
        pid: process.pid,
        basePort,
        portCount: input.portCount ?? 0,
        ttlMs: input.ttlMs,
      }),
    );
    if (!slice.ok) return finishCancel(slice.error);
    inverses.push(leaseInverse(slice.value.leaseId));
    leases.push(slice.value);
  }

  // 3 — the cell enters LANDING
  const granted = transition(cell, { type: "leaseGranted" });
  if (!granted.ok) return finishCancel(granted.error);
  current = granted.value;

  // 5 — the shared mount row and this cell's hold on it, appended atomically: a concurrent
  // landing of the same repository cannot create a second row, and no writer can observe this
  // cell's hold missing while the row is already counted for it.
  const mount = contained(() =>
    holdMount(db, {
      factoryId: cell.factoryId,
      repoPath: cell.repoPath,
      cellId: cell.id,
      attemptId,
    }),
  );
  if (!mount.ok) return finishCancel(setupFailed(mount.error));
  inverses.push(async () => {
    const released = await releaseMount(db, {
      factoryId: cell.factoryId,
      repoPath: cell.repoPath,
      cellId: cell.id,
      attemptId,
    });
    // A row another cell holds, or one this factory registered durably, outlives this cell on
    // purpose: releaseMount reports that as success, so only a real store failure lands here.
    return released.ok ? undefined : `release mount ${cell.repoPath}: ${released.error.message}`;
  });

  // 6 — worktree. Only the handle this call receives can reverse this step, so the inverse is
  // registered before the attempt but acts on a handle that a failed add never produced.
  let worktree: WorktreeHandle | undefined;
  reachedWorktree = true;
  inverses.push(async () => {
    if (worktree === undefined) {
      // The add failed: whatever it left behind is unprovable debris. It was reported as residue
      // when it happened, and nothing here may delete it — so this inverse is already complete.
      return undefined;
    }
    const removed = await worktree.remove();
    return removed.ok ? undefined : `remove worktree ${worktree.path}: ${removed.error.message}`;
  });
  const created = await containedAsync(() =>
    createWorktree({
      repo: cell.repoPath,
      factoryId: cell.factoryId,
      cellId: cell.id,
      baseRef: "HEAD",
    }),
  );
  if (!created.ok) {
    // Unprovable debris: the cell fails, and the cancellation must stop before the lease and mount
    // inverses so the reservations outlive whatever a failed add left. `failedLanding.retry()` will
    // refuse while the residue stands and complete once an operator has cleared it.
    // Re-checked on every retry: this inverse settles only once nothing unprovable is left, so a
    // retry refuses while the debris stands and completes after the operator has cleared it.
    inverses.push(async () => {
      const left = await residueAt(cell.repoPath, cell.factoryId, cell.id);
      return left === undefined ? undefined : `unprovable residue: ${left}`;
    });
    return finishCancel(setupFailed(created.error));
  }
  worktree = created.value;
  createdIdentity = created.value.identity;

  // 7 — the destination checkout must ignore .mstar/ before the charter lands in it. A reused
  // cell branch can carry a different .gitignore from the source checkout that was checked before.
  const ignored = await containedAsync(() => assertHarnessIgnored(worktree.path));
  if (!ignored.ok) return finishCancel(setupFailed(ignored.error));

  const charter = await containedAsync(() => writeCharter(worktree.path, input.charterText));
  if (!charter.ok) return finishCancel(setupFailed(charter.error));

  // 8 — dependencies, fail-closed
  const setup = await containedAsync(() =>
    // exactOptionalPropertyTypes: absent options must not be passed as undefined.
    provision(worktree.path, {
      ...(input.storeDir === undefined ? {} : { storeDir: input.storeDir }),
      ...(input.cacheDir === undefined ? {} : { cacheDir: input.cacheDir }),
    }),
  );
  if (!setup.ok) return finishCancel(setupFailed(setup.error));

  // Test seam: a throw here is a landing fault like any other and must unwind, not escape.
  const seam = contained(() => {
    input.beforeReady?.();
    return ok(undefined);
  });
  if (!seam.ok) return finishCancel(setupFailed(seam.error));

  // 9 — the cell is READY, but only while *both* reservations that admit it are live and are
  // still this cell's, proven in one transaction so one cannot lapse between the two reads.
  const reservations = contained(() => leasesHeldBy(db, cell.id, leases));
  if (!reservations.ok) return finishCancel(setupFailed(reservations.error));
  if (!reservations.value) {
    const expired: DomainError = {
      code: "LANDING_FAILED",
      message: "the reservation expired before the cell was ready",
      details: {
        reason: "lease_expired_before_ready",
        kind: "slot+port_slice",
        epochs: leases.map((lease) => lease.epoch),
      },
    };
    return finishCancel(setupFailed(expired));
  }
  const landed = transition(current, { type: "landed" });
  if (!landed.ok) return finishCancel(landed.error);

  return {
    ok: true,
    value: {
    cell: landed.value,
    mount: mount.value,
    leases,
    worktree,
    charterPath: charter.value,
    setup: setup.value,
    teardownInFlight,
    destroy: async () => {
      const failure = await drain();
      if (failure !== undefined) {
        return err("LANDING_FAILED", "cell teardown incomplete; its reservations are kept", {
          reason: "destroy_incomplete",
          failure,
        });
      }
      return ok(undefined);
    },
    },
  };
}
