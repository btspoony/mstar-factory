import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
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

interface Owned {
  readonly path: boolean;
  readonly branch: boolean;
}

/**
 * Best effort: the worktree is locked, so removal needs the lock released and a double force.
 * Each part is undone only when this call created it, so a live cell is never touched.
 */
async function disposeWorktree(repo: string, path: string, branch: string, owned: Owned): Promise<void> {
  if (owned.path) {
    await runGit(repo, ["worktree", "unlock", path]);
    const removed = await runGit(repo, ["worktree", "remove", "--force", "--force", path]);
    if (!removed.ok) {
      await rm(path, { recursive: true, force: true });
      await runGit(repo, ["worktree", "prune"]);
    }
  }
  if (owned.branch) await runGit(repo, ["branch", "-D", branch]);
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

  // Only what this call created may be rolled back; a live cell already owns these.
  const owned: Owned = {
    path: !existsSync(path),
    branch: !(await runGit(repo, ["rev-parse", "--verify", `refs/heads/${branch}`])).ok,
  };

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
    await disposeWorktree(repo, path, branch, owned);
    return err("LANDING_FAILED", "worktree creation failed", {
      reason: "worktree_create_failed",
      exitCode: added.code,
      stderr: added.stderr.trim(),
    });
  }

  return ok({
    path,
    branch,
    async remove(): Promise<Result<void>> {
      await disposeWorktree(repo, path, branch, { path: true, branch: true });
      if (existsSync(path)) {
        return err("LANDING_FAILED", "worktree directory survived removal", { path });
      }
      const listed = await runGit(repo, ["branch", "--list", branch]);
      if (listed.ok && listed.stdout.trim() !== "") {
        return err("LANDING_FAILED", "worktree branch survived removal", { branch });
      }
      return ok(undefined);
    },
  });
}
