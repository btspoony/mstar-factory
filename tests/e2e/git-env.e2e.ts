import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/**
 * A launcher's Git context, installed before the fixture module is evaluated: `GIT_DIR=… vitest`
 * or a parent worktree's environment would otherwise address that repository instead of the
 * fixture's root. Only the fixture's own module-scope isolation can clear this, so the decoy has
 * to exist before the import.
 */
const decoy = mkdtempSync(join(tmpdir(), "mstar-e2e-decoy-"));
/**
 * `git init` writes its object store to `GIT_OBJECT_DIRECTORY` when set, so this directory is the
 * one place a leak would show up: it must still be empty after the fixture commits.
 */
const decoyObjects = join(decoy, "objects");
mkdirSync(decoyObjects);
process.env.GIT_DIR = join(decoy, "gitdir");
process.env.GIT_WORK_TREE = decoy;
process.env.GIT_INDEX_FILE = join(decoy, "index");
process.env.GIT_COMMON_DIR = join(decoy, "common");
process.env.GIT_OBJECT_DIRECTORY = decoyObjects;

const { git, makeRepo } = await import("./fixtures/repo.js");

describe("git environment", () => {
  afterAll(() => {
    rmSync(decoy, { recursive: true, force: true });
  });

  // QC2 F-001: the fixture's writes stay inside its own root, never in the launcher's repository,
  // and never in the launcher's object store.
  it("initializes and commits inside the temp root despite inherited Git overrides", () => {
    const temp = makeRepo();
    try {
      expect(existsSync(join(temp.repo, ".git"))).toBe(true);
      expect(git(temp.repo, "rev-list", "--count", "HEAD").trim()).toBe("1");
    } finally {
      rmSync(temp.root, { recursive: true, force: true });
    }

    expect(readdirSync(decoy)).toEqual(["objects"]);
    expect(readdirSync(decoyObjects)).toEqual([]);
  });
});
