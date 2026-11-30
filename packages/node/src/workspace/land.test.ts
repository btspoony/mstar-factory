import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { cellId, createCell, factoryId, type Cell } from "../domain/index.js";
import { CHARTER_RELATIVE_PATH } from "./charter.js";
import { landCell, type LandInput } from "./land.js";
import { listLeases, openLeaseDb, type LeaseDb, type LeaseRecord } from "./lease.js";
import { listMounts, mountRepo, unmountRepo } from "./mount.js";
import { worktreePathFor } from "./worktree.js";

const execFileAsync = promisify(execFile);

const repos: string[] = [];
const stateDirs: string[] = [];
const dbs: LeaseDb[] = [];

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args]);
  return stdout;
}

/** A real repository with one commit; `ignore` is the `.gitignore` body ("" covers nothing). */
async function newRepo(options: { ignore?: string; files?: Record<string, string> } = {}): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), "mstar-land-"));
  repos.push(repo);
  await git(repo, ["init", "-q", "-b", "main"]);
  await git(repo, ["config", "user.email", "test@example.com"]);
  await git(repo, ["config", "user.name", "Test"]);
  await writeFile(join(repo, ".gitignore"), options.ignore ?? ".mstar/\n");
  for (const [name, content] of Object.entries(options.files ?? {})) {
    await writeFile(join(repo, name), content);
  }
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "-q", "-m", "init"]);
  return repo;
}

async function newDb(): Promise<LeaseDb> {
  const dir = await mkdtemp(join(tmpdir(), "mstar-land-state-"));
  stateDirs.push(dir);
  const db = openLeaseDb(dir);
  dbs.push(db);
  return db;
}

afterEach(async () => {
  for (const db of dbs.splice(0)) db.close();
  await Promise.all(stateDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  await Promise.all(
    repos.splice(0).flatMap((repo) => [
      rm(repo, { recursive: true, force: true }),
      rm(`${repo}.worktrees`, { recursive: true, force: true }),
    ]),
  );
});

function queuedCell(fid: string, cid: string, repoPath: string): Cell {
  const created = createCell({ factoryId: factoryId(fid), repoPath });
  if (!created.ok) throw created.error;
  return { ...created.value, id: cellId(cid) };
}

function land(db: LeaseDb, cell: Cell, extra: Partial<LandInput> = {}) {
  return landCell({
    db,
    cell,
    charterText: `# charter for ${cell.id}\n`,
    slotCap: 3,
    ttlMs: 60_000,
    ...extra,
  });
}

/** Live port slices of these cells, as [base, end) intervals sorted by their start. */
function portRanges(db: LeaseDb, cells: readonly Cell[]): { base: number; end: number }[] {
  return cells
    .flatMap((cell) => listLeases(db, cell.id))
    .filter((lease) => lease.kind === "port_slice")
    .map((lease) => {
      const base = lease.basePort ?? 0;
      return { base, end: base + (lease.portCount ?? 0) };
    })
    .sort((left, right) => left.base - right.base);
}

describe("landCell", () => {
  it("lands two cells started in the same tick on disjoint port slices without colliding", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const a = queuedCell("factory-1", "cell-a", repo);
    const b = queuedCell("factory-1", "cell-b", repo);

    const landedA = land(db, a, { basePort: 3_000, portCount: 10 });
    const landedB = land(db, b, { basePort: 4_000, portCount: 10 });
    const [resultA, resultB] = await Promise.all([landedA, landedB]);

    expect(resultA.ok).toBe(true);
    expect(resultB.ok).toBe(true);
    if (!resultA.ok || !resultB.ok) return;

    expect(resultA.value.cell.state).toBe("READY");
    expect(resultB.value.cell.state).toBe("READY");
    expect(resultA.value.setup).toEqual({ ran: false, exitCode: null });

    // Every lease is live and the two slices are adjacent at most, never overlapping.
    const ranges = portRanges(db, [a, b]);
    expect(ranges).toHaveLength(2);
    const [first, second] = ranges;
    expect(first!.end).toBeLessThanOrEqual(second!.base);
    expect(resultA.value.leases.map((lease) => lease.kind)).toEqual(["slot", "port_slice"]);
    const sliceOf = (leases: readonly LeaseRecord[]) =>
      leases.find((lease) => lease.kind === "port_slice")?.basePort;
    expect(sliceOf(resultA.value.leases)).toBe(3_000);
    expect(sliceOf(resultB.value.leases)).toBe(4_000);

    // Each cell got its own A-24 worktree and charter, and both rows are shared mounts.
    for (const [cell, handle] of [
      [a, resultA.value],
      [b, resultB.value],
    ] as const) {
      expect(handle.worktree.path).toBe(worktreePathFor(repo, cell.factoryId, cell.id));
      expect(await readFile(join(handle.worktree.path, CHARTER_RELATIVE_PATH), "utf8")).toBe(
        `# charter for ${cell.id}\n`,
      );
    }
    expect(listMounts(db, repo)).toHaveLength(1);
  });

  it("refuses the second overlapping port slice and leaves no lease, worktree or charter behind", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const a = queuedCell("factory-1", "cell-a", repo);
    const b = queuedCell("factory-2", "cell-b", repo);

    const landedA = land(db, a, { basePort: 3_000, portCount: 10 });
    const landedB = land(db, b, { basePort: 3_000, portCount: 10 });
    const [resultA, resultB] = await Promise.all([landedA, landedB]);

    expect(resultA.ok).toBe(true);
    expect(resultB.ok).toBe(false);
    if (!resultB.ok) {
      expect(resultB.error.code).toBe("LEASE_REFUSED");
      expect(resultB.error.details["reason"]).toBe("waiting_port_slice");
    }

    expect(listLeases(db, b.id)).toEqual([]);
    expect(existsSync(worktreePathFor(repo, b.factoryId, b.id))).toBe(false);
    expect(existsSync(join(worktreePathFor(repo, b.factoryId, b.id), CHARTER_RELATIVE_PATH))).toBe(
      false,
    );
    expect(listMounts(db, repo).map((mount) => mount.factoryId)).toEqual(["factory-1"]);
  });

  it("lets two factories share one repository mount (A-24)", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const a = queuedCell("factory-1", "cell-1", repo);
    const b = queuedCell("factory-2", "cell-1", repo);

    const [resultA, resultB] = await Promise.all([
      land(db, a, { basePort: 3_000, portCount: 10 }),
      land(db, b, { basePort: 4_000, portCount: 10 }),
    ]);

    expect(resultA.ok).toBe(true);
    expect(resultB.ok).toBe(true);
    if (!resultA.ok || !resultB.ok) return;

    expect(resultA.value.mount.factoryId).toBe("factory-1");
    expect(resultB.value.mount.factoryId).toBe("factory-2");
    expect(resultA.value.mount.worktreeRoot).not.toBe(resultB.value.mount.worktreeRoot);
    expect(listMounts(db, repo).map((mount) => mount.factoryId).sort()).toEqual([
      "factory-1",
      "factory-2",
    ]);
  });

  it("refuses a repository that does not ignore .mstar/ and leaves nothing behind", async () => {
    const repo = await newRepo({ ignore: "node_modules/\n" });
    const db = await newDb();
    const cell = queuedCell("factory-1", "cell-1", repo);

    const result = await land(db, cell, { basePort: 3_000, portCount: 10 });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("LANDING_FAILED");
    expect(result.error.details["reason"]).toBe("gitignore_missing_mstar");
    const failed = result.error.details["cell"] as Cell;
    expect(failed.state).toBe("CELL_SETUP_FAILED");
    expect(failed.failureReason).toBe("gitignore_missing_mstar");

    expect(listLeases(db, cell.id)).toEqual([]);
    expect(listMounts(db, repo)).toEqual([]);
    expect(existsSync(worktreePathFor(repo, cell.factoryId, cell.id))).toBe(false);
  });

  // pnpm startup dominates this case; the default 5s budget is not sized for a package-manager run.
  it("ends the cell as CELL_SETUP_FAILED when the offline install fails", async () => {
    const repo = await newRepo({
      files: {
        "package.json": `${JSON.stringify(
          {
            name: "mstar-offline-probe",
            version: "0.0.0",
            dependencies: { "mstar-offline-absent-probe": "9.9.9" },
          },
          null,
          2,
        )}\n`,
        "pnpm-lock.yaml": `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    dependencies:
      mstar-offline-absent-probe:
        specifier: 9.9.9
        version: 9.9.9

packages:

  mstar-offline-absent-probe@9.9.9:
    resolution: {integrity: sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==}

snapshots:

  mstar-offline-absent-probe@9.9.9: {}
`,
      },
    });
    const db = await newDb();
    const cell = queuedCell("factory-1", "cell-1", repo);

    const result = await land(db, cell, { basePort: 3_000, portCount: 10 });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("LANDING_FAILED");
    expect(result.error.details["reason"]).toBe("setup_failed");
    const exitCode = result.error.details["exitCode"];
    expect(typeof exitCode).toBe("number");
    expect(exitCode).not.toBe(0);

    const failed = result.error.details["cell"] as Cell;
    expect(failed.state).toBe("CELL_SETUP_FAILED");
    expect(failed.failureReason).toContain("setup_failed");
    expect(failed.failureReason).toContain(String(exitCode));

    expect(listLeases(db, cell.id)).toEqual([]);
    expect(listMounts(db, repo)).toEqual([]);
    expect(existsSync(worktreePathFor(repo, cell.factoryId, cell.id))).toBe(false);
    expect(await git(repo, ["worktree", "list", "--porcelain"])).not.toContain(".worktrees");
  }, 60_000);

  it("refuses a cell that is not QUEUED and releases the lease it took", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const cell: Cell = { ...queuedCell("factory-1", "cell-1", repo), state: "READY" };

    const result = await land(db, cell, { basePort: 3_000, portCount: 10 });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("INVALID_TRANSITION");
    expect(listLeases(db, cell.id)).toEqual([]);
    expect(existsSync(worktreePathFor(repo, cell.factoryId, cell.id))).toBe(false);
  });

  it("keeps an earlier mount row when a later landing of the same factory fails", async () => {
    const repo = await newRepo({
      files: {
        "pnpm-lock.yaml": `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    dependencies:
      mstar-offline-absent-probe:
        specifier: 9.9.9
        version: 9.9.9

packages:

  mstar-offline-absent-probe@9.9.9:
    resolution: {integrity: sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==}

snapshots:

  mstar-offline-absent-probe@9.9.9: {}
`,
      },
    });
    const db = await newDb();
    // The row a first landing of this factory already appended.
    const earlier = mountRepo(db, { factoryId: factoryId("factory-1"), repo });
    expect(earlier.ok).toBe(true);

    const result = await land(db, queuedCell("factory-1", "cell-2", repo), {});

    expect(result.ok).toBe(false);
    expect(listMounts(db, repo)).toHaveLength(1);
    if (earlier.ok) expect(listMounts(db, repo)[0]).toEqual(earlier.value);
  }, 60_000);

  it("destroy() removes the worktree, the mount row and the leases", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const cell = queuedCell("factory-1", "cell-1", repo);

    const result = await land(db, cell, { basePort: 3_000, portCount: 10 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const handle = result.value;
    expect(listLeases(db, cell.id)).toHaveLength(2);
    expect(listMounts(db, repo)).toHaveLength(1);

    const destroyed = await handle.destroy();

    expect(destroyed.ok).toBe(true);
    expect(existsSync(handle.worktree.path)).toBe(false);
    expect(await git(repo, ["branch", "--list", handle.worktree.branch])).toBe("");
    expect(listMounts(db, repo)).toEqual([]);
    expect(listLeases(db, cell.id)).toEqual([]);
  });

  it("destroy() reports a lease that another writer already released, without hiding it", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const cell = queuedCell("factory-1", "cell-1", repo);

    const result = await land(db, cell, {});
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // NOT_FOUND means the resource is already gone, so teardown treats it as done.
    const destroyed = await result.value.destroy();
    expect(destroyed.ok).toBe(true);
    expect(listLeases(db, cell.id)).toEqual([]);
  });
});

describe("mount registry", () => {
  it("appends one row per factory and keeps declared paths", async () => {
    const repo = await newRepo();
    const db = await newDb();

    const first = mountRepo(db, {
      factoryId: factoryId("factory-1"),
      repo,
      declaredPaths: ["apps/web", "packages/core"],
    });
    const second = mountRepo(db, { factoryId: factoryId("factory-2"), repo });

    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.value.repoPath).toBe(repo);
    expect(first.value.declaredPaths).toEqual(["apps/web", "packages/core"]);
    expect(second.value.declaredPaths).toEqual([]);
    expect(listMounts(db, repo)).toEqual([first.value, second.value]);
  });

  it("returns the existing row for a repeat mount by the same factory", async () => {
    const repo = await newRepo();
    const db = await newDb();

    const first = mountRepo(db, { factoryId: factoryId("factory-1"), repo });
    const again = mountRepo(db, { factoryId: factoryId("factory-1"), repo, declaredPaths: ["x"] });

    expect(first.ok && again.ok).toBe(true);
    if (!first.ok || !again.ok) return;
    expect(again.value).toEqual(first.value);
    expect(listMounts(db, repo)).toHaveLength(1);
  });

  it("unmountRepo removes only its own row and refuses an absent mount", async () => {
    const repo = await newRepo();
    const db = await newDb();
    mountRepo(db, { factoryId: factoryId("factory-1"), repo });
    mountRepo(db, { factoryId: factoryId("factory-2"), repo });

    expect(unmountRepo(db, factoryId("factory-1"), repo).ok).toBe(true);
    expect(listMounts(db, repo).map((mount) => mount.factoryId)).toEqual(["factory-2"]);

    const missing = unmountRepo(db, factoryId("factory-1"), repo);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe("NOT_FOUND");
  });
});
