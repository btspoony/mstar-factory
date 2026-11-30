import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { chmod, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { cellId, factoryId, type CellId, type FactoryId } from "../domain/index.js";
import { CHARTER_RELATIVE_PATH, assertHarnessIgnored, writeCharter } from "./charter.js";
import { branchFor, createWorktree, worktreePathFor, worktreeRootFor } from "./worktree.js";

const execFileAsync = promisify(execFile);

const repos: string[] = [];

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args]);
  return stdout;
}

/** A real repository with one commit; `ignore` is the `.gitignore` body ("" covers nothing). */
async function newRepo(ignore = ".mstar/\n"): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), "mstar-worktree-"));
  repos.push(repo);
  await git(repo, ["init", "-q", "-b", "main"]);
  await git(repo, ["config", "user.email", "test@example.com"]);
  await git(repo, ["config", "user.name", "Test"]);
  await writeFile(join(repo, ".gitignore"), ignore);
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "-q", "-m", "init"]);
  return repo;
}

afterEach(async () => {
  await Promise.all(
    repos.splice(0).flatMap((repo) => [
      rm(repo, { recursive: true, force: true }),
      rm(`${repo}.worktrees`, { recursive: true, force: true }),
    ]),
  );
});

const ids = (fid: string, cid: string): { factoryId: FactoryId; cellId: CellId } => ({
  factoryId: factoryId(fid),
  cellId: cellId(cid),
});

describe("createWorktree", () => {
  it("lands the A-24 path on its derived branch, locked with the reason", async () => {
    const repo = await newRepo();
    const { factoryId: fid, cellId: cid } = ids("factory-1", "cell-1");

    const created = await createWorktree({ repo, factoryId: fid, cellId: cid, baseRef: "HEAD" });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const path = worktreePathFor(repo, fid, cid);
    expect(worktreeRootFor(repo, fid)).toBe(join(`${repo}.worktrees`, "factory", "factory-1"));
    expect(worktreeRootFor(`${repo}/`, fid)).toBe(worktreeRootFor(repo, fid));
    expect(created.value.path).toBe(path);
    expect(created.value.branch).toBe("factory/factory-1/cell-1");

    const list = await git(repo, ["worktree", "list", "--porcelain"]);
    // git reports the symlink-resolved path (macOS /var -> /private/var).
    expect(list).toContain(`worktree ${realpathSync(path)}\n`);
    expect(list).toContain("branch refs/heads/factory/factory-1/cell-1");
    expect(list).toContain("locked mstar-factory:factory-1/cell-1");
    expect((await git(path, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()).toBe(
      "factory/factory-1/cell-1",
    );

    const removed = await created.value.remove();
    expect(removed.ok).toBe(true);
    expect(existsSync(path)).toBe(false);
    // The branch survives teardown: it is reused across attempts, so no handle may delete it.
    expect(await git(repo, ["branch", "--list", "factory/factory-1/cell-1"])).not.toBe("");
  });

  it("refuses a second worktree for a landed cell and leaves the first intact", async () => {
    const repo = await newRepo();
    const input = { repo, ...ids("factory-1", "cell-1"), baseRef: "HEAD" };
    const first = await createWorktree(input);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await createWorktree(input);
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.error.code).toBe("LANDING_FAILED");
    expect(first.value.path).toBe(worktreePathFor(repo, input.factoryId, input.cellId));
    expect((await git(first.value.path, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()).toBe(
      first.value.branch,
    );
  });

  it("lets only one of two concurrent calls own the cell", async () => {
    const repo = await newRepo();
    const input = { repo, ...ids("factory-1", "cell-race"), baseRef: "HEAD" };

    const [first, second] = await Promise.all([createWorktree(input), createWorktree(input)]);
    const results = [first, second];
    expect(results.filter((result) => result.ok)).toHaveLength(1);

    const loser = results.find((result) => !result.ok);
    expect(loser?.ok).toBe(false);
    if (loser === undefined || loser.ok) return;
    expect(loser.error.code).toBe("LANDING_FAILED");
    expect(loser.error.details.reason).toBe("worktree_exists");
    // The loser never names or marks a resource it cannot prove it created.
    expect(loser.error.details.residualPath).toBeUndefined();
    expect(loser.error.details.residualCleanup).toBeUndefined();

    const winner = results.find((result) => result.ok);
    if (winner === undefined || !winner.ok) return;
    const path = worktreePathFor(repo, input.factoryId, input.cellId);
    expect(winner.value.path).toBe(path);
    expect(existsSync(path)).toBe(true);
    const list = await git(repo, ["worktree", "list", "--porcelain"]);
    expect(list).toContain(`worktree ${realpathSync(path)}\n`);
    expect(list).toContain("locked mstar-factory:factory-1/cell-race");
    expect((await git(path, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()).toBe(winner.value.branch);
  });

  it("never removes a worktree another owner locked under this path", async () => {
    const repo = await newRepo();
    const { factoryId: fid, cellId: cid } = ids("factory-1", "cell-1");
    const path = worktreePathFor(repo, fid, cid);
    // A live worktree at the same path but locked by a different cell.
    await git(repo, [
      "worktree",
      "add",
      "--lock",
      "--reason",
      "mstar-factory:factory-9/cell-9",
      "-b",
      "factory/factory-9/cell-9",
      path,
      "HEAD",
    ]);

    const created = await createWorktree({ repo, factoryId: fid, cellId: cid, baseRef: "HEAD" });
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error.details.reason).toBe("worktree_exists");
    expect(existsSync(path)).toBe(true);
    expect((await git(path, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()).toBe(
      "factory/factory-9/cell-9",
    );
    expect(await git(repo, ["branch", "--list", "factory/factory-9/cell-9"])).not.toBe("");
  });

  it("refuses a stale handle whose worktree was re-created for the same cell", async () => {
    const repo = await newRepo();
    const input = { repo, ...ids("factory-1", "cell-1"), baseRef: "HEAD" };

    const first = await createWorktree(input);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect((await first.value.remove()).ok).toBe(true);

    const second = await createWorktree(input);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    const stale = await first.value.remove();
    expect(stale.ok).toBe(false);
    if (stale.ok) return;
    expect(stale.error.code).toBe("LANDING_FAILED");
    expect(stale.error.details.reason).toBe("worktree_not_owned");

    const path = worktreePathFor(repo, input.factoryId, input.cellId);
    expect(existsSync(path)).toBe(true);
    expect(await git(repo, ["branch", "--list", second.value.branch])).not.toBe("");
    const list = await git(repo, ["worktree", "list", "--porcelain"]);
    expect(list).toContain(`worktree ${realpathSync(path)}\n`);
    expect(list).toContain("locked mstar-factory:factory-1/cell-1");

    expect((await second.value.remove()).ok).toBe(true);
    expect(existsSync(path)).toBe(false);
  });

  it("leaves no directory, registration or branch when the base ref is missing", async () => {
    const repo = await newRepo();
    const { factoryId: fid, cellId: cid } = ids("factory-1", "cell-x");

    const created = await createWorktree({ repo, factoryId: fid, cellId: cid, baseRef: "no-such-ref" });
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error.code).toBe("LANDING_FAILED");

    const path = worktreePathFor(repo, fid, cid);
    expect(existsSync(path)).toBe(false);
    expect(await git(repo, ["branch", "--list", branchFor(fid, cid)])).toBe("");
    expect(await git(repo, ["worktree", "list", "--porcelain"])).not.toContain(path);
  });
});

describe("WorktreeHandle.remove ownership", () => {
  it("refuses when the worktree identity cannot be read", async () => {
    const repo = await newRepo();
    const input = { repo, ...ids("factory-1", "cell-1"), baseRef: "HEAD" };
    const created = await createWorktree(input);
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    // An unreadable parent makes statSync of the worktree itself fail: unverifiable, not owned.
    const parent = worktreeRootFor(repo, input.factoryId);
    await chmod(parent, 0o000);
    const refused = await created.value.remove();
    await chmod(parent, 0o755);

    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.error.code).toBe("LANDING_FAILED");
    expect(refused.error.details.reason).toBe("worktree_not_owned");
    expect(refused.error.details.detail).toBe("identity_unverifiable");

    const path = worktreePathFor(repo, input.factoryId, input.cellId);
    expect(existsSync(path)).toBe(true);
    expect(await git(repo, ["branch", "--list", created.value.branch])).not.toBe("");
    expect(await git(repo, ["worktree", "list", "--porcelain"])).toContain(
      "locked mstar-factory:factory-1/cell-1",
    );
    expect((await created.value.remove()).ok).toBe(true);
  });
});

describe("WorktreeHandle.remove", () => {
  it("reports failure instead of success when removal cannot be verified", async () => {
    const repo = await newRepo();
    const created = await createWorktree({
      repo,
      ...ids("factory-1", "cell-1"),
      baseRef: "HEAD",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    // Without a repository git cannot list or remove anything: the check is unverifiable.
    await rename(join(repo, ".git"), join(repo, ".git-moved"));
    const removed = await created.value.remove();
    await rename(join(repo, ".git-moved"), join(repo, ".git"));

    expect(removed.ok).toBe(false);
    if (removed.ok) return;
    expect(removed.error.code).toBe("LANDING_FAILED");
    expect(removed.error.details.reason).toBe("worktree_list_failed");
  });
});

describe("assertHarnessIgnored", () => {
  it("refuses a repository whose .gitignore does not cover .mstar/", async () => {
    const refused = await assertHarnessIgnored(await newRepo("node_modules/\n"));
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.error.code).toBe("LANDING_FAILED");
    expect(refused.error.details.reason).toBe("gitignore_missing_mstar");

    const accepted = await assertHarnessIgnored(await newRepo());
    expect(accepted.ok).toBe(true);
  });
});

describe("writeCharter", () => {
  it("lands the charter inside the worktree without a pending status line", async () => {
    const repo = await newRepo();
    const { factoryId: fid, cellId: cid } = ids("factory-1", "cell-1");
    const created = await createWorktree({ repo, factoryId: fid, cellId: cid, baseRef: "HEAD" });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const written = await writeCharter(created.value.path, "# Charter\n");
    expect(written.ok).toBe(true);
    if (!written.ok) return;
    expect(written.value).toBe(join(created.value.path, CHARTER_RELATIVE_PATH));
    expect(await readFile(written.value, "utf8")).toBe("# Charter\n");
    expect(await git(created.value.path, ["status", "--porcelain"])).toBe("");
  });
});
