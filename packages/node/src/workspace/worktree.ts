import { execFile } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { err, ok, type CellId, type FactoryId, type Result } from "../domain/index.js";

interface GitRun {
  readonly ok: boolean;
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runGit(cwd: string, args: readonly string[]): Promise<GitRun> {
  return new Promise((settle) => {
    execFile("git", ["-C", cwd, ...args], (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === "number" ? error.code : null;
      settle({ ok: error === null, code, stdout, stderr });
    });
  });
}

/** A-24: `<parent-of-repo>/<repo-basename>.worktrees/factory/<factoryId>`. */
export function worktreeRootFor(repo: string, factoryId: FactoryId): string {
  const absolute = resolve(repo);
  return join(`${dirname(absolute)}/${basename(absolute)}.worktrees`, "factory", factoryId);
}

export function worktreePathFor(repo: string, factoryId: FactoryId, cellId: CellId): string {
  return join(worktreeRootFor(repo, factoryId), cellId);
}

export function branchFor(factoryId: FactoryId, cellId: CellId): string {
  return `factory/${factoryId}/${cellId}`;
}

export interface WorktreeHandle {
  readonly path: string;
  readonly branch: string;
  remove(): Promise<Result<void>>;
}

export interface CreateWorktreeInput {
  readonly repo: string;
  readonly factoryId: FactoryId;
  readonly cellId: CellId;
  readonly baseRef: string;
}

interface Registration {
  readonly path: string;
  readonly lockReason: string | null;
}

function normalizePath(value: string): string {
  try {
    return realpathSync(value);
  } catch {
    return resolve(value);
  }
}

function parseRegistrations(porcelain: string): readonly Registration[] {
  return porcelain
    .split("\n\n")
    .flatMap((block) => {
      const lines = block.split("\n");
      const path = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
      if (path === undefined) return [];
      const lock = lines.find((line) => line === "locked" || line.startsWith("locked "));
      return [{ path, lockReason: lock === undefined ? null : lock.slice("locked ".length) || null }];
    });
}

/** `check-ignore` style: a repository that cannot be listed is unverifiable, never "absent". */
async function registrationAt(repo: string, path: string): Promise<Result<Registration | undefined>> {
  const listed = await runGit(repo, ["worktree", "list", "--porcelain"]);
  if (!listed.ok) {
    return err("LANDING_FAILED", "worktree list failed", {
      reason: "worktree_list_failed",
      exitCode: listed.code,
      stderr: listed.stderr.trim(),
    });
  }
  const target = normalizePath(path);
  const match = parseRegistrations(listed.stdout).find(
    (entry) => normalizePath(entry.path) === target,
  );
  return ok(match);
}

/**
 * The directory itself, not the cell name: the lock reason repeats for a re-created cell, so a
 * retained handle needs something only the original directory carries.
 */
interface PathIdentity {
  readonly dev: number;
  readonly ino: number;
  readonly birthtimeMs: number;
}

function pathIdentity(path: string): PathIdentity | undefined {
  try {
    const found = statSync(path);
    return { dev: found.dev, ino: found.ino, birthtimeMs: found.birthtimeMs };
  } catch {
    return undefined;
  }
}

function sameIdentity(actual: PathIdentity, expected: PathIdentity): boolean {
  return (
    actual.dev === expected.dev &&
    actual.ino === expected.ino &&
    actual.birthtimeMs === expected.birthtimeMs
  );
}

/**
 * Removes the worktree only when both its lock reason and, when the handle carries one, the
 * directory identity prove this call owns it; then the branch.
 * No repository-wide prune: another registration is never this call's to drop.
 */
async function removeOwned(
  repo: string,
  path: string,
  branch: string,
  reason: string,
  identity?: PathIdentity,
): Promise<Result<void>> {
  const present = pathIdentity(path);
  if (identity !== undefined && present !== undefined && !sameIdentity(present, identity)) {
    return err("LANDING_FAILED", "the worktree at this path was replaced by another", {
      reason: "worktree_not_owned",
      path,
      detail: "identity_mismatch",
    });
  }

  const found = await registrationAt(repo, path);
  if (!found.ok) return found;
  if (found.value !== undefined) {
    if (found.value.lockReason !== reason) {
      return err("LANDING_FAILED", "worktree path is locked by another owner", {
        reason: "worktree_not_owned",
        path,
        lockReason: found.value.lockReason,
      });
    }
    await runGit(repo, ["worktree", "unlock", path]);
    const removed = await runGit(repo, ["worktree", "remove", "--force", "--force", path]);
    if (!removed.ok) {
      return err("LANDING_FAILED", "worktree removal failed", {
        reason: "worktree_remove_failed",
        path,
        exitCode: removed.code,
        stderr: removed.stderr.trim(),
      });
    }
  }

  const branches = await runGit(repo, ["branch", "--list", branch]);
  if (!branches.ok) {
    return err("LANDING_FAILED", "branch list failed", {
      reason: "branch_list_failed",
      exitCode: branches.code,
      stderr: branches.stderr.trim(),
    });
  }
  if (branches.stdout.trim() !== "") {
    const deleted = await runGit(repo, ["branch", "-D", branch]);
    if (!deleted.ok) {
      return err("LANDING_FAILED", "branch removal failed", {
        reason: "branch_remove_failed",
        branch,
        exitCode: deleted.code,
        stderr: deleted.stderr.trim(),
      });
    }
  }

  if (existsSync(path)) {
    return err("LANDING_FAILED", "worktree directory survived removal", {
      reason: "worktree_survived",
      path,
    });
  }
  return ok(undefined);
}

/**
 * A-24: the branch is derived, never taken from input, and the worktree is locked so a
 * stray `git worktree prune` cannot reclaim a live cell.
 */
export async function createWorktree(
  input: CreateWorktreeInput,
): Promise<Result<WorktreeHandle>> {
  const { repo } = input;
  const path = worktreePathFor(repo, input.factoryId, input.cellId);
  const branch = branchFor(input.factoryId, input.cellId);
  const reason = `mstar-factory:${input.factoryId}/${input.cellId}`;

  const added = await runGit(repo, [
    "worktree",
    "add",
    "--lock",
    "--reason",
    reason,
    "-b",
    branch,
    path,
    input.baseRef,
  ]);
  if (!added.ok) {
    // git refuses an existing path or branch before creating anything: that refusal names
    // another owner, and rolling back there would delete a live cell.
    if (/already exists|already registered/i.test(added.stderr)) {
      return err("LANDING_FAILED", "the cell worktree or branch already exists", {
        reason: "worktree_exists",
        exitCode: added.code,
        stderr: added.stderr.trim(),
        residualPath: existsSync(path) ? path : null,
        residualCleanup: existsSync(path) ? "required" : "none",
      });
    }
    // Another call may hold this cell with the same lock reason and `git worktree add` reports
    // its own partial creations the same way, so a failed add is never grounds to delete.
    // Whatever it left behind is surfaced instead of swallowed.
    const registered = await registrationAt(repo, path);
    if (!registered.ok) return registered;
    const leftover =
      registered.value !== undefined || existsSync(path) ? path : null;
    return err("LANDING_FAILED", "worktree creation failed", {
      reason: "worktree_create_failed",
      exitCode: added.code,
      stderr: added.stderr.trim(),
      residualPath: leftover,
      residualCleanup: leftover === null ? "none" : "required",
    });
  }

  const identity = pathIdentity(path);
  return ok({
    path,
    branch,
    remove(): Promise<Result<void>> {
      return removeOwned(repo, path, branch, reason, identity);
    },
  });
}
