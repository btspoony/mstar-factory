import {
  err,
  ok,
  transition,
  type Cell,
  type DomainError,
  type Result,
} from "../domain/index.js";
import { assertHarnessIgnored, writeCharter } from "./charter.js";
import { provision, type SetupEvidence } from "./install.js";
import { acquireLease, releaseLease, type LeaseDb, type LeaseRecord } from "./lease.js";
import { listMounts, mountRepo, unmountRepo, type MountRow } from "./mount.js";
import { createWorktree, type WorktreeHandle } from "./worktree.js";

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
}

export interface CellHandle {
  readonly cell: Cell;
  readonly mount: MountRow;
  readonly leases: readonly LeaseRecord[];
  readonly worktree: WorktreeHandle;
  readonly charterPath: string;
  readonly setup: SetupEvidence;
  /** Reverse of the landing sequence: worktree, mount row, leases. */
  destroy(): Promise<Result<void>>;
}

/** An inverse step settles to a failure description, or `undefined` when it reversed its step. */
type Undo = () => Promise<string | undefined>;

/** Every completed step is reversed, newest first; one failing inverse never stops the rest. */
async function unwind(undo: readonly Undo[]): Promise<string | undefined> {
  const failures: string[] = [];
  for (const step of [...undo].reverse()) {
    const failure = await step();
    if (failure !== undefined) failures.push(failure);
  }
  return failures.length === 0 ? undefined : failures.join("; ");
}

/** The cell keeps the cause's reason, and the exit code when the cause carried one. */
function failureReasonOf(cause: DomainError): string {
  const reason = String(cause.details["reason"] ?? cause.code);
  const exitCode = cause.details["exitCode"];
  return typeof exitCode === "number" ? `${reason} (exit ${exitCode})` : reason;
}

export async function landCell(input: LandInput): Promise<Result<CellHandle>> {
  const { db, cell } = input;
  const undo: Undo[] = [];
  let current = cell;

  /** Reverses every completed step and keeps the original error; a rollback failure is added, never hidden. */
  const cancel = async (error: DomainError): Promise<Result<CellHandle>> => {
    const rollback = await unwind(undo);
    return {
      ok: false,
      error:
        rollback === undefined ? error : { ...error, details: { ...error.details, rollback } },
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

  const release = (leaseId: string): Undo => async () => {
    const released = releaseLease(db, leaseId);
    // NOT_FOUND means the lease is already gone, which is what the rollback wanted.
    return released.ok || released.error.code === "NOT_FOUND"
      ? undefined
      : `release ${leaseId}: ${released.error.message}`;
  };

  // 1 — slot
  const slot = acquireLease(db, {
    kind: "slot",
    factoryId: cell.factoryId,
    cellId: cell.id,
    pid: process.pid,
    slotCap: input.slotCap,
    ttlMs: input.ttlMs,
  });
  if (!slot.ok) return cancel(slot.error);
  undo.push(release(slot.value.leaseId));
  const leases: LeaseRecord[] = [slot.value];

  // 2 — port slice
  if (input.basePort !== undefined) {
    // A basePort without a portCount is not a slice; the lease layer is the one that refuses it.
    const slice = acquireLease(db, {
      kind: "port_slice",
      factoryId: cell.factoryId,
      cellId: cell.id,
      pid: process.pid,
      basePort: input.basePort,
      portCount: input.portCount ?? 0,
      ttlMs: input.ttlMs,
    });
    if (!slice.ok) return cancel(slice.error);
    undo.push(release(slice.value.leaseId));
    leases.push(slice.value);
  }

  // 3 — the cell enters LANDING
  const granted = transition(cell, { type: "leaseGranted" });
  if (!granted.ok) return cancel(granted.error);
  current = granted.value;

  // 4 — the repository must already ignore .mstar/
  const ignored = await assertHarnessIgnored(cell.repoPath);
  if (!ignored.ok) return cancel(setupFailed(ignored.error));

  // 5 — mount row. A row this factory already had belongs to an earlier landing, so only a
  // row appended here is ours to reverse.
  const alreadyMounted = listMounts(db, cell.repoPath).some(
    (row) => row.factoryId === cell.factoryId,
  );
  const mount = mountRepo(db, { factoryId: cell.factoryId, repo: cell.repoPath });
  if (!mount.ok) return cancel(setupFailed(mount.error));
  if (!alreadyMounted) {
    undo.push(async () => {
      const removed = unmountRepo(db, cell.factoryId, cell.repoPath);
      return removed.ok || removed.error.code === "NOT_FOUND"
        ? undefined
        : `unmount ${cell.repoPath}: ${removed.error.message}`;
    });
  }

  // 6 — worktree
  const worktree = await createWorktree({
    repo: cell.repoPath,
    factoryId: cell.factoryId,
    cellId: cell.id,
    baseRef: "HEAD",
  });
  if (!worktree.ok) return cancel(setupFailed(worktree.error));
  undo.push(async () => {
    const removed = await worktree.value.remove();
    return removed.ok ? undefined : `remove worktree ${worktree.value.path}: ${removed.error.message}`;
  });

  // 7 — charter (it lives inside the worktree, so removing the worktree reverses it)
  const charter = await writeCharter(worktree.value.path, input.charterText);
  if (!charter.ok) return cancel(setupFailed(charter.error));

  // 8 — dependencies, fail-closed
  const setup = await provision(worktree.value.path);
  if (!setup.ok) return cancel(setupFailed(setup.error));

  // 9 — the cell is READY
  const landed = transition(current, { type: "landed" });
  if (!landed.ok) return cancel(landed.error);

  return ok({
    cell: landed.value,
    mount: mount.value,
    leases,
    worktree: worktree.value,
    charterPath: charter.value,
    setup: setup.value,
    destroy: async () => {
      const failure = await unwind(undo);
      return failure === undefined
        ? ok(undefined)
        : err("LANDING_FAILED", "cell teardown incomplete", {
            reason: "destroy_incomplete",
            failures: failure,
          });
    },
  });
}
