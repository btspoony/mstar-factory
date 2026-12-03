import { execFile } from "node:child_process";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { rm, readdir, readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { err, ok, validSegment, type CellId, type FactoryId, type Result } from "../domain/index.ts";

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

/**
 * The one anchor every A-24 path is proven against. It is derived from `repo` alone, so an id can
 * never move the root it is validated against — that was the flaw in proving "inside the root"
 * with a root built from the id under test.
 */
export function factoryAnchorFor(repo: string): string {
  const absolute = resolve(repo);
  return resolve(`${dirname(absolute)}/${basename(absolute)}.worktrees`, "factory");
}

/**
 * Resolves a cell's A-24 path and proves it is exactly `<anchor>/<fid>/<cid>`. Both ids are
 * validated as single segments here, so a constructor-bypassing id cannot reach `git` or `rm`.
 */
function ownedPath(
  repo: string,
  factoryId: FactoryId,
  cellId: CellId,
): Result<{ readonly path: string; readonly branch: string }> {
  let factory: string;
  let cell: string;
  try {
    factory = validSegment(factoryId, "factoryId");
    cell = validSegment(cellId, "cellId");
  } catch (cause) {
    return err("LANDING_FAILED", "the cell path segments are not usable", {
      reason: "id_invalid",
      cause: String(cause),
    });
  }
  const anchor = factoryAnchorFor(repo);
  const path = resolve(anchor, factory, cell);
  if (dirname(path) !== resolve(anchor, factory) || dirname(dirname(path)) !== anchor) {
    return err("LANDING_FAILED", "the cell path is not exactly inside its factory", {
      reason: "residue_outside_factory_root",
      path,
      root: anchor,
    });
  }
  return ok({ path, branch: `factory/${factory}/${cell}` });
}

/** A-24: `<parent-of-repo>/<repo-basename>.worktrees/factory/<factoryId>/<cellId>`. */
export function worktreePathFor(repo: string, factoryId: FactoryId, cellId: CellId): string {
  return join(factoryAnchorFor(repo), factoryId, cellId);
}

/** A-24: `<parent-of-repo>/<repo-basename>.worktrees/factory/<factoryId>`. */
export function worktreeRootFor(repo: string, factoryId: FactoryId): string {
  return join(factoryAnchorFor(repo), factoryId);
}

export function branchFor(factoryId: FactoryId, cellId: CellId): string {
  return `factory/${factoryId}/${cellId}`;
}

export interface WorktreeHandle {
  readonly path: string;
  readonly branch: string;
  /** The directory identity captured at creation; ownership evidence for cleanup callers. */
  readonly identity: PathIdentity;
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

/**
 * Git records real paths, so a registration is only comparable once both sides are. A path that no
 * longer exists — or whose parents are gone too — cannot be realpath'd, so the nearest existing
 * ancestor is canonicalized and the absent suffix kept verbatim.
 */
function normalizePath(value: string): string {
  let current = resolve(value);
  const suffix: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(current), ...suffix.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(value); // nothing on this path exists
      suffix.push(basename(current));
      current = parent;
    }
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
 * This cell's own admin entry, so a missing directory can be unregistered without touching any
 * other registration: `git worktree prune` is repository-wide and would drop unrelated stale
 * entries (an unmounted disk's worktree, for one). The entry is found by reading each entry's
 * recorded `gitdir`, never by guessing a directory name from the path (two paths can share a
 * basename).
 */
async function adminEntryFor(repo: string, path: string): Promise<Result<string | undefined>> {
  const common = await runGit(repo, ["rev-parse", "--git-common-dir"]);
  if (!common.ok) {
    return err("LANDING_FAILED", "the git directory cannot be read", {
      reason: "worktree_list_failed",
      exitCode: common.code,
      stderr: common.stderr.trim(),
    });
  }
  const root = resolve(repo, common.stdout.trim());
  const entries = join(root, "worktrees");
  let names: string[];
  try {
    names = await readdir(entries);
  } catch (cause) {
    // No admin directory at all: nothing is registered, which is the desired end state.
    if (typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT") {
      return ok(undefined);
    }
    return err("LANDING_FAILED", "the worktree admin directory cannot be read", {
      reason: "worktree_list_failed",
      cause: String(cause),
    });
  }
  const target = normalizePath(join(path, ".git"));
  for (const name of names) {
    let recorded: string;
    try {
      recorded = (await readFile(join(entries, name, "gitdir"), "utf8")).trim();
    } catch {
      continue; // an entry without a gitdir file is not this cell's
    }
    if (normalizePath(recorded) === target) return ok(join(entries, name));
  }
  return ok(undefined);
}

/**
 * The directory itself, not the cell name: the lock reason repeats for a re-created cell, so a
 * retained handle needs something only the original directory carries.
 */
export interface PathIdentity {
  readonly dev: number;
  readonly ino: number;
  readonly birthtimeMs: number;
}

/**
 * Presence of the *entry*, independent of what it points at. `stat` follows symlinks, so a
 * dangling lockfile symlink stats as ENOENT while the committed entry is still there.
 */
export function entryState(path: string): PathState {
  try {
    const found = lstatSync(path);
    return {
      kind: "present",
      identity: { dev: found.dev, ino: found.ino, birthtimeMs: found.birthtimeMs },
    };
  } catch (cause) {
    const code = (cause as { code?: unknown }).code;
    return code === "ENOENT" ? { kind: "absent" } : { kind: "unverifiable" };
  }
}

/** `absent` and `unverifiable` are different facts: only the first may be treated as gone. */
export type PathState =
  | { readonly kind: "present"; readonly identity: PathIdentity }
  | { readonly kind: "absent" }
  | { readonly kind: "unverifiable" };

export function pathState(path: string): PathState {
  try {
    const found = statSync(path);
    return {
      kind: "present",
      identity: { dev: found.dev, ino: found.ino, birthtimeMs: found.birthtimeMs },
    };
  } catch (cause) {
    // Only ENOENT proves the directory is gone. EACCES, EPERM, EIO, EBUSY and anything else mean
    // this process cannot inspect it, which is "present and unverifiable", never "absent".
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
 * Removes the directory only, and only when the identity captured at creation still matches and
 * the registration still points at this branch. The branch is never touched: `factory/<fid>/<cid>`
 * is reused across attempts, so no handle can prove the branch it sees is the one it created.
 * Branch removal belongs to `cleanWorktreeResidue`. An ownership fact that cannot be read is a
 * refusal, never an assumption; no repository-wide prune.
 */
async function removeOwned(
  repo: string,
  path: string,
  branch: string,
  identity: PathIdentity | undefined,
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
    // Nothing left to remove, and the branch is not this call's evidence to delete.
    return ok(undefined);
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
    // A concurrent caller may have removed it between the checks above and this call: that is the
    // desired end state, not a failure. Anything else is a real refusal.
    if (!removed.ok && pathState(path).kind !== "absent") {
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

  // The directory is provably gone. The branch stays: see this function's contract.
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

/** A-24: the plan's canonical lock reason. It is not ownership evidence, only a lock label. */
export function lockReasonFor(factoryId: FactoryId, cellId: CellId): string {
  return `mstar-factory:${factoryId}/${cellId}`;
}

/** `absent` and `unverifiable` are different facts: a failed listing proves nothing. */
type BranchState = "present" | "absent" | "unverifiable";

async function branchState(repo: string, branch: string): Promise<BranchState> {
  const listed = await runGit(repo, ["branch", "--list", branch]);
  if (!listed.ok) return "unverifiable";
  return listed.stdout.trim() === "" ? "absent" : "present";
}

/**
 * What is left at a cell's A-24 path that this process cannot prove it created: a registration, a
 * directory, or the derived branch. Reporting only — nothing here is deleted.
 */
export async function residueAt(
  repo: string,
  factoryId: FactoryId,
  cellId: CellId,
): Promise<string | undefined> {
  const path = worktreePathFor(repo, factoryId, cellId);
  const branch = branchFor(factoryId, cellId);
  const found: string[] = [];

  const registration = await registrationAt(repo, path);
  if (!registration.ok) return `residue_unverifiable: ${registration.error.message}`;
  if (registration.value !== undefined) found.push(`a registration at ${path}`);

  // An inspection that fails is residue, not absence: treating it as absent would let a teardown
  // release reservations under a directory nobody could read.
  const state = pathState(path);
  if (state.kind === "unverifiable") return `residue_unverifiable: ${path} cannot be inspected`;
  if (state.kind === "present") found.push(`a directory at ${path}`);

  const branches = await branchState(repo, branch);
  if (branches === "unverifiable") return `residue_unverifiable: branch ${branch} cannot be listed`;
  if (branches === "present") found.push(`the branch ${branch}`);

  return found.length === 0 ? undefined : found.join(", ");
}

/**
 * Operator path: clears everything at one cell's A-24 path — registration, directory and derived
 * branch. It is explicit and destructive by design, and it is the only way to clear debris that a
 * failed add left behind, because the process cannot prove it created any of it. It is also the
 * only thing that deletes a branch, and only once the cell's directory is provably absent. Never
 * called from the normal landing/teardown flow.
 */
export async function cleanWorktreeResidue(input: {
  readonly repo: string;
  readonly factoryId: FactoryId;
  readonly cellId: CellId;
  /**
   * The directory identity the caller captured. When given, the target must still be that
   * directory: a later re-land of the same cell is a different directory and is refused.
   */
  readonly expect?: PathIdentity;
}): Promise<Result<void>> {
  const { repo } = input;
  // Prove the target against the repo-derived anchor before touching anything: ids are validated
  // at construction, but a recursive delete re-proves the exact path it is about to remove.
  const owned = ownedPath(repo, input.factoryId, input.cellId);
  if (!owned.ok) return owned;
  const { path, branch } = owned.value;
  const residue = await residueAt(repo, input.factoryId, input.cellId);
  if (residue === undefined) return ok(undefined);

  // Every ownership proof comes before the first destructive step. Deleting the registration and
  // only then comparing identity is how a stale callback consumed a later, valid READY worktree.
  const state = pathState(path);
  if (state.kind === "unverifiable") {
    return err("LANDING_FAILED", "operator cleanup cannot inspect the directory", {
      reason: "residue_unverifiable",
      path,
    });
  }
  if (input.expect !== undefined && state.kind === "present" && !sameIdentity(state.identity, input.expect)) {
    // A directory that is not the one this attempt captured is someone else's (a re-landed
    // cell); nothing has been touched yet, so refusing here leaves it intact.
    return err("LANDING_FAILED", "the residue is not the one this attempt left", {
      reason: "residue_not_owned",
      path,
    });
  }

  const registration = await registrationAt(repo, path);
  if (!registration.ok) return registration;
  if (registration.value !== undefined) {
    if (registration.value.branch !== branch) {
      return err("LANDING_FAILED", "the residue is registered to another branch", {
        reason: "residue_not_owned",
        path,
        branch: registration.value.branch,
      });
    }
    // Unlock, verify the path still matches what the caller proved, then remove. A registration
    // that changes hands in between is left alone rather than force-removed.
    await runGit(repo, ["worktree", "unlock", path]);
    const afterUnlock = pathState(path);
    if (
      input.expect !== undefined &&
      afterUnlock.kind === "present" &&
      !sameIdentity(afterUnlock.identity, input.expect)
    ) {
      return err("LANDING_FAILED", "the residue changed while it was unlocked", {
        reason: "residue_not_owned",
        path,
      });
    }
    if (afterUnlock.kind === "absent") {
      // `git worktree remove` refuses a registration whose directory is gone, which is exactly
      // the state `removeOwned` routes here. `git worktree prune` would clear it, but prune is
      // repository-wide: it also drops unrelated stale entries (a worktree on an unmounted disk).
      // Removing this cell's own admin entry is the same end state, bounded to the operator's cell.
      const entry = await adminEntryFor(repo, path);
      if (!entry.ok) return entry;
      if (entry.value !== undefined) {
        try {
          await rm(entry.value, { recursive: true, force: true });
        } catch (cause) {
          return err("LANDING_FAILED", "operator cleanup could not remove the registration", {
            reason: "worktree_remove_failed",
            path,
            cause: String(cause),
          });
        }
      }
      const still = await registrationAt(repo, path);
      if (!still.ok) return still;
      if (still.value !== undefined) {
        return err("LANDING_FAILED", "operator cleanup could not clear the registration", {
          reason: "worktree_survived",
          path,
        });
      }
    } else {
      const removed = await runGit(repo, ["worktree", "remove", "--force", "--force", path]);
      if (!removed.ok) {
        return err("LANDING_FAILED", "operator cleanup could not remove the registration", {
          reason: "worktree_remove_failed",
          path,
          stderr: removed.stderr.trim(),
        });
      }
    }
  }
  if (state.kind === "present") {
    try {
      await rm(path, { recursive: true, force: true });
    } catch (cause) {
      // `force` swallows ENOENT only; every other errno must stay a typed refusal.
      return err("LANDING_FAILED", "operator cleanup could not remove the directory", {
        reason: "residue_remove_failed",
        path,
        cause: String(cause),
      });
    }
  }
  if (pathState(path).kind !== "absent") {
    return err("LANDING_FAILED", "operator cleanup could not remove the directory", {
      reason: "worktree_survived",
      path,
    });
  }
  // A branch is only deletable here: explicitly asked for this cell, and its directory is gone.
  return deleteBranch(repo, branch);
}

/**
 * A-24: the branch is derived, never taken from input, and the worktree is locked so a
 * stray `git worktree prune` cannot reclaim a live cell.
 */
export async function createWorktree(
  input: CreateWorktreeInput,
): Promise<Result<WorktreeHandle>> {
  const { repo } = input;
  // The same anchored proof runs before git: an id that could not address a cell never reaches
  // `git worktree add`, so no registration or branch is created outside the factory.
  const owned = ownedPath(repo, input.factoryId, input.cellId);
  if (!owned.ok) return owned;
  const { path, branch } = owned.value;
  const reason = lockReasonFor(input.factoryId, input.cellId);

  // The branch is reused across attempts (teardown never deletes it), so an existing one is
  // checked out rather than re-created. `-b` is only for a cell that never had a branch.
  const existing = await branchState(repo, branch);
  if (existing === "unverifiable") {
    return err("LANDING_FAILED", "the cell's branch cannot be listed", {
      reason: "branch_list_failed",
      branch,
    });
  }
  const added = await runGit(repo, [
    "worktree",
    "add",
    "--lock",
    "--reason",
    reason,
    ...(existing === "present" ? [] : ["-b", branch]),
    path,
    existing === "present" ? branch : input.baseRef,
  ]);
  if (!added.ok) {
    // Nothing is deleted here: this process cannot prove it created whatever a failed add left.
    // An existing registration is another invocation's; anything else is reported as residue so
    // the caller keeps its reservations and an operator decides what to clear.
    const registered = await registrationAt(repo, path);
    const occupied =
      /already registered/i.test(added.stderr) ||
      (registered.ok && registered.value !== undefined);
    const residue = occupied ? undefined : await residueAt(repo, input.factoryId, input.cellId);
    return err("LANDING_FAILED", "worktree creation failed", {
      reason: occupied ? "worktree_exists" : "worktree_create_failed",
      path,
      exitCode: added.code,
      stderr: added.stderr.trim(),
      ...(residue === undefined ? {} : { residue }),
    });
  }

  // Ownership lives in this closure only: the directory identity captured at creation. It is
  // never re-derived from disk, a lock reason or another invocation's registration. A capture
  // that fails is not a handle: publishing one would reach READY with a checkout that can never
  // be reversed, so the add is reported and the caller keeps its reservations.
  const atCreation = pathState(path);
  if (atCreation.kind !== "present") {
    return err("LANDING_FAILED", "the new worktree's identity could not be captured", {
      reason: "worktree_identity_unavailable",
      path,
      detail: atCreation.kind,
      residue: (await residueAt(repo, input.factoryId, input.cellId)) ?? path,
    });
  }
  const identity = atCreation.identity;
  return ok({
    path,
    branch,
    identity,
    remove(): Promise<Result<void>> {
      return removeOwned(repo, path, branch, identity);
    },
  });
}
