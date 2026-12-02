import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { err, ok, type Result } from "../domain/index.ts";

/** A-15: where a landed cell's charter lives inside its worktree. */
export const CHARTER_RELATIVE_PATH = ".mstar/runtime/charter.md";

/** `git check-ignore` exits 1 for "no matching pattern" and 128 outside a repository. */
const NOT_IGNORED = 1;

function checkIgnore(repo: string): Promise<number | null> {
  return new Promise((settle) => {
    execFile(
      "git",
      ["-C", repo, "check-ignore", "-q", CHARTER_RELATIVE_PATH],
      (error) => settle(error === null ? 0 : typeof error.code === "number" ? error.code : null),
    );
  });
}

/**
 * A-15: the repository's own `.gitignore` must cover `.mstar/` before a cell opens.
 * The provisioner never writes the rule — it refuses.
 */
export async function assertHarnessIgnored(repo: string): Promise<Result<void>> {
  const code = await checkIgnore(repo);
  if (code === 0) return ok(undefined);
  if (code === NOT_IGNORED) {
    return err("LANDING_FAILED", "repository does not ignore .mstar/", {
      reason: "gitignore_missing_mstar",
    });
  }
  return err("LANDING_FAILED", "git check-ignore could not inspect the repository", {
    reason: "gitignore_check_failed",
    exitCode: code,
  });
}

export async function writeCharter(worktreePath: string, content: string): Promise<Result<string>> {
  const charterPath = join(resolve(worktreePath), CHARTER_RELATIVE_PATH);
  try {
    await mkdir(dirname(charterPath), { recursive: true });
    await writeFile(charterPath, content, "utf8");
  } catch (cause) {
    return err("LANDING_FAILED", "charter write failed", {
      reason: "charter_write_failed",
      path: charterPath,
      cause: String(cause),
    });
  }
  return ok(charterPath);
}
