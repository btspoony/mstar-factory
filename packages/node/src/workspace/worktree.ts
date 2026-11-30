import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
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
  readonly branch: string | null;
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
      const ref = lines.find((line) => line.startsWith("branch "))?.slice("branch ".length);
      return [
        {
          path,
          lockReason: lock === undefined ? null : lock.slice("locked ".length) || null,
          branch: ref === undefined ? null : (ref.split("/").slice(2).join("/") || null),
        },
      ];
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

/** `absent` and `unverifiable` are different facts: only the first may be treated as gone. */
type PathState =
  | { readonly kind: "present"; readonly identity: PathIdentity }
  | { readonly kind: "absent" }
  | { readonly kind: "unverifiable" };

function pathState(path: string): PathState {
  try {
    const found = statSync(path);
    return {
      kind: "present",
      identity: { dev: found.dev, ino: found.ino, birthtimeMs: found.birthtimeMs },
    };
  } catch (cause) {
    // ENOENT is the worktree being gone; EACCES and friends mean this call cannot tell.
    const code = (cause as { code?: unknown }).code;
    return code === "ENOENT" ? { kind: "absent" } : { kind: "unverifiable" };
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
 * Removes the worktree only when the directory identity captured at creation still matches and
 * the registration still points at this branch; then the branch. The lock reason alone is not
 * proof — it repeats for every attempt on the same cell. An ownership fact that cannot be read is
 * a refusal, never an assumption. No repository-wide prune: another registration is never this
 * call's to drop.
 */
async function removeOwned(
  repo: string,
  path: string,
  branch: string,
  reason: string,
  identity: PathIdentity | undefined,
  attempt: Attempt,
): Promise<Result<void>> {
  // Ownership is decided before anything is deleted, in this order: the recorded identity, the
  // path's current state, then the registration. An unreadable fact is a refusal, never "absent".
  if (identity === undefined) {
    return err("LANDING_FAILED", "the worktree has no recorded identity to verify", {
      reason: "worktree_not_owned",
      path,
      detail: "identity_missing",
    });
  }

  const state = pathState(path);
  if (state.kind === "unverifiable") {
    return err("LANDING_FAILED", "the worktree identity cannot be read", {
      reason: "worktree_not_owned",
      path,
      detail: "identity_unverifiable",
    });
  }
  if (state.kind === "present" && !sameIdentity(state.identity, identity)) {
    return err("LANDING_FAILED", "the worktree at this path was replaced by another", {
      reason: "worktree_not_owned",
      path,
      detail: "identity_mismatch",
    });
  }
  if (state.kind === "absent") {
    // Gone already. Still registered means git holds a registration this call cannot verify.
    const registered = await registrationAt(repo, path);
    if (!registered.ok) return registered;
    if (registered.value !== undefined) {
      return err("LANDING_FAILED", "the worktree is registered but its directory is gone", {
        reason: "worktree_not_owned",
        path,
        detail: "registration_without_directory",
      });
    }
    return finishOwned(repo, branch, attempt);
  }

  const found = await registrationAt(repo, path);
  if (!found.ok) return found;
  if (found.value === undefined) {
    // The directory is here (identity matched) but git no longer registers it: removing it is not
    // this call's evidence to produce, and the branch must not go while its worktree survives.
    return err("LANDING_FAILED", "the worktree exists without a registration", {
      reason: "worktree_not_owned",
      path,
      detail: "registration_missing",
    });
  }
  if (found.value !== undefined) {
    if (found.value.branch !== branch) {
      return err("LANDING_FAILED", "worktree path is registered to another branch", {
        reason: "worktree_not_owned",
        path,
        branch: found.value.branch,
      });
    }
    if (found.value.lockReason !== null) await runGit(repo, ["worktree", "unlock", path]);
    const removed = await runGit(repo, ["worktree", "remove", "--force", "--force", path]);
    if (!removed.ok) {
      return err("LANDING_FAILED", "worktree removal failed", {
        reason: "worktree_remove_failed",
        path,
        exitCode: removed.code,
        stderr: removed.stderr.trim(),
      });
    }
    // Proof of removal, not git's exit status: the path must no longer be stat-able.
    if ((await pathState(path)).kind !== "absent") {
      return err("LANDING_FAILED", "worktree directory survived removal", {
        reason: "worktree_survived",
        path,
      });
    }
  }

  // Only reached after the directory is provably gone, so the branch has no user left.
  return finishOwned(repo, branch, attempt);
}

/** Last step of an owned removal: the branch, then this attempt's record. */
async function finishOwned(
  repo: string,
  branch: string,
  attempt: Attempt,
): Promise<Result<void>> {
  const deleted = await deleteBranch(repo, branch);
  if (!deleted.ok) return deleted;
  await rm(await attemptRecordFor(repo, attempt.path), { force: true });
  return ok(undefined);
}


/** Deleting a branch that is already gone is the desired end state, not a failure. */
async function deleteBranch(repo: string, branch: string): Promise<Result<void>> {
  const branches = await runGit(repo, ["branch", "--list", branch]);
  if (!branches.ok) {
    return err("LANDING_FAILED", "branch list failed", {
      reason: "branch_list_failed",
      exitCode: branches.code,
      stderr: branches.stderr.trim(),
    });
  }
  if (branches.stdout.trim() === "") return ok(undefined);
  const deleted = await runGit(repo, ["branch", "-D", branch]);
  if (!deleted.ok) {
    return err("LANDING_FAILED", "branch removal failed", {
      reason: "branch_remove_failed",
      branch,
      exitCode: deleted.code,
      stderr: deleted.stderr.trim(),
    });
  }
  return ok(undefined);
}

/** A-24: the canonical lock reason. Attempt identity lives in the attempt record, never here. */
export function lockReasonFor(factoryId: FactoryId, cellId: CellId): string {
  return `mstar-factory:${factoryId}/${cellId}`;
}

/**
 * Attempt identity for one `createWorktree` call. It is written as a sidecar inside the worktree's
 * git admin directory (`<common-git-dir>/worktrees/<name>/mstar-attempt`), the only place a
 * *failed* add can leave evidence: the cell's path may belong to another attempt, and the lock
 * reason is the same string for every attempt on the cell.
 */
interface Attempt {
  readonly id: string;
  readonly path: string;
  readonly factoryId: FactoryId;
  readonly cellId: CellId;
}

async function attemptRecordFor(cwd: string, path: string): Promise<string> {
  const common = await runGit(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const root = common.ok ? common.stdout.trim() : join(path, ".git");
  return join(root, "worktrees", basename(path), "mstar-attempt");
}

/**
 * True when this call's attempt record is still on disk under the path's admin directory, i.e.
 * the registration and directory at `path` are this attempt's own. A missing record proves nothing
 * is left, so it is never an ownership claim.
 */
async function holdsAttempt(repo: string, attempt: Attempt): Promise<boolean> {
  return existsSync(await attemptRecordFor(repo, attempt.path));
}

/**
 * A failed `git worktree add` is not proof nothing was created: a checkout that dies after the
 * branch leaves one behind. Cleanup touches a registration only when **this** attempt's record is
 * still in its admin directory — a foreign attempt, live or not, is left alone and reported. The
 * branch goes only once no directory is left at the path, so a survivor never loses its branch.
 */
async function removeAbandoned(
  repo: string,
  path: string,
  branch: string,
  attempt: Attempt,
): Promise<string | undefined> {
  const residue: string[] = [];
  const owned = await holdsAttempt(repo, attempt);

  const listed = await runGit(repo, ["worktree", "list", "--porcelain"]);
  if (!listed.ok) return `worktree list failed after a failed add: ${listed.stderr.trim()}`;
  const target = normalizePath(path);
  const registration = parseRegistrations(listed.stdout).find(
    (entry) => normalizePath(entry.path) === target,
  );
  if (registration !== undefined) {
    if (!owned) {
      residue.push(`${path} is registered to another attempt and was left alone`);
    } else if (registration.lockReason !== lockReasonFor(attempt.factoryId, attempt.cellId)) {
      residue.push(`${path} carries an unexpected lock reason`);
    } else {
      await runGit(repo, ["worktree", "unlock", path]);
      const removed = await runGit(repo, ["worktree", "remove", "--force", "--force", path]);
      if (!removed.ok) residue.push(`${path} could not be removed: ${removed.stderr.trim()}`);
    }
  }
  // An unregistered directory is never deleted: nothing proves this call made it.
  if (existsSync(path)) {
    residue.push(`${path} still exists`);
    // A surviving directory keeps its branch, whoever ends up owning it.
    return residue.join("; ");
  }

  const deleted = await deleteBranch(repo, branch);
  if (!deleted.ok) residue.push(`branch ${branch} could not be removed: ${deleted.error.message}`);
  return residue.length === 0 ? undefined : residue.join("; ");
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
  const reason = lockReasonFor(input.factoryId, input.cellId);
  const attempt: Attempt = {
    id: randomUUID(),
    path,
    factoryId: input.factoryId,
    cellId: input.cellId,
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
    // An occupied cell means this call created nothing and cleans nothing: either git names an
    // existing registration, or the path is already registered for this cell (the concurrent
    // winner). A path that is merely blocked by a foreign directory is different — git made the
    // branch before failing — so cleanup runs and reports the debris it cannot remove.
    const registered = await registrationAt(repo, path);
    const occupied =
      /already registered/i.test(added.stderr) ||
      (registered.ok && registered.value !== undefined);
    const residue = occupied ? undefined : await removeAbandoned(repo, path, branch, attempt);
    return err("LANDING_FAILED", "worktree creation failed", {
      reason: occupied ? "worktree_exists" : "worktree_create_failed",
      path,
      exitCode: added.code,
      stderr: added.stderr.trim(),
      ...(residue === undefined ? {} : { residue }),
    });
  }

  // Written after the add so cleanup can prove the attempt owns what it finds; git creates the
  // admin directory as part of `worktree add`, so this is the only write a failed add cannot do.
  const record = await attemptRecordFor(repo, path);
  try {
    await mkdir(dirname(record), { recursive: true });
    await writeFile(record, `${attempt.id}\n`, "utf8");
  } catch (cause) {
    return err("LANDING_FAILED", "attempt record could not be written", {
      reason: "attempt_record_failed",
      path,
      cause: String(cause),
    });
  }

  // Captured now, so a later remove() can prove the directory is still this one. A handle
  // without it refuses to remove rather than fall back to the repeating cell name.
  const atCreation = pathState(path);
  const identity = atCreation.kind === "present" ? atCreation.identity : undefined;
  return ok({
    path,
    branch,
    remove(): Promise<Result<void>> {
      return removeOwned(repo, path, branch, reason, identity, attempt);
    },
  });
}
