import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface TempRepo {
  /** The `mkdtemp` root: worktrees land at `<root>/repo.worktrees/factory/…`, inside it. */
  readonly root: string;
  readonly repo: string;
  readonly stateDir: string;
  cleanup(): Promise<void>;
}

/**
 * Repository overrides a launcher may carry (`GIT_DIR=… git status` prefixes, a parent worktree's
 * env). Clearing them here covers the whole e2e worker: the fixture's own `git`, the in-process
 * Hub's `git`, and the spawned Hub, which inherits this process's environment. `PATH` is untouched
 * — the no-toolchain `GET /env` case depends on it.
 *
 * The call is at module scope because every e2e file imports this fixture before it runs Git.
 *
 * The list is `git rev-parse --local-env-vars` (git 2.55). Every one of them scopes Git to another
 * repository; a selector left behind — `GIT_OBJECT_DIRECTORY` especially — sends `git init`'s
 * object writes outside the temp root, where removing the root cannot undo them.
 */
const GIT_LOCAL_ENV_VARS = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR",
] as const;

for (const name of GIT_LOCAL_ENV_VARS) {
  delete process.env[name];
}

/** `git` for one repository; returns stdout so a test can read `worktree list --porcelain`. */
export function git(cwd: string, ...args: readonly string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

/**
 * One temp root per test: `<root>/repo` plus `<root>/state` for the lease DB.
 *
 * The commit carries its own identity: CI has no global git config. No `pnpm-lock.yaml` is
 * committed, so `provision` takes A-14's `absent` branch and no install ever runs.
 *
 * The root's owner is this function until it returns: a setup failure removes the root itself,
 * because no caller can hold a cleanup handle for a repo it never received.
 */
export function makeRepo(): TempRepo {
  const root = mkdtempSync(join(tmpdir(), "mstar-e2e-"));
  const repo = join(root, "repo");
  const stateDir = join(root, "state");
  try {
    mkdirSync(repo);
    git(repo, "init", "-b", "main");
    // A-15: without `.mstar/` every landing fails `gitignore_missing_mstar`.
    writeFileSync(join(repo, ".gitignore"), ".mstar/\n");
    writeFileSync(join(repo, "README.md"), "# e2e\n");
    git(repo, "add", "-A");
    git(
      repo,
      "-c",
      "user.name=e2e",
      "-c",
      "user.email=e2e@localhost",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "init",
    );
  } catch (cause) {
    rmSync(root, { recursive: true, force: true });
    throw cause;
  }
  return { root, repo, stateDir, cleanup: () => rm(root, { recursive: true, force: true }) };
}
