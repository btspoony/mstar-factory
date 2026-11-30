import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { cellId, createCell, factoryId, type Cell } from "../domain/index.js";
import { CHARTER_RELATIVE_PATH } from "./charter.js";
import { landCell, type LandInput } from "./land.js";
import { listLeases, openLeaseDb, type LeaseDb, type LeaseRecord } from "./lease.js";
import { holdMount, listMounts, mountRepo, releaseMount, unmountRepo } from "./mount.js";
import {
  branchFor,
  cleanWorktreeResidue,
  factoryAnchorFor,
  createWorktree,
  residueAt,
  worktreePathFor,
  worktreeRootFor,
} from "./worktree.js";

const execFileAsync = promisify(execFile);

const repos: string[] = [];
const stateDirs: string[] = [];
const stores: string[] = [];
const dbs: LeaseDb[] = [];

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args]);
  return stdout;
}

/** `git` for steps whose own exit status is the evidence, so a failure is returned not thrown. */
async function runGitFor(
  cwd: string,
  args: readonly string[],
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const { promise, resolve } = deferred<{ ok: boolean; stdout: string; stderr: string }>();
  execFile("git", ["-C", cwd, ...args], (error, stdout, stderr) =>
    resolve({ ok: error === null, stdout, stderr }),
  );
  return promise;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** A real repository with one commit; `ignore` is the `.gitignore` body ("" covers nothing). */
async function newRepo(options: { ignore?: string; files?: Record<string, string> } = {}): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), "mstar-land-"));
  repos.push(repo);
  await git(repo, ["init", "-q", "-b", "main"]);
  await git(repo, ["config", "user.email", "test@example.com"]);
  await git(repo, ["config", "user.name", "Test"]);
  // Host-global excludes, hooks and signing must not decide a fixture's outcome.
  await git(repo, ["config", "core.excludesFile", join(tmpdir(), "mstar-no-excludes")]);
  await git(repo, ["config", "core.hooksPath", join(repo, ".git", "no-hooks")]);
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

/** An isolated pnpm store+cache pair, so an offline install cannot read the host's. */
async function isolatedPnpm(): Promise<{ storeDir: string; cacheDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "mstar-land-pnpm-"));
  stores.push(root);
  const storeDir = join(root, "store");
  const cacheDir = join(root, "cache");
  await mkdir(storeDir, { recursive: true });
  await mkdir(cacheDir, { recursive: true });
  return { storeDir, cacheDir };
}

/** A manifest and lockfile naming a package no offline store can hold, so install must fail. */
const ABSENT_PACKAGE_FILES = {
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
};

afterEach(async () => {
  for (const db of dbs.splice(0)) db.close();
  await Promise.all(
    [...stateDirs.splice(0), ...stores.splice(0)].map((dir) => rm(dir, { recursive: true, force: true })),
  );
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

/**
 * The same connection, with `prepare` throwing for a matching statement: a real sqlite fault,
 * injected. `times` bounds the fault, so a retry can hit a store that has healed.
 */
function dbFailingOn(db: LeaseDb, match: string, times = Number.POSITIVE_INFINITY): LeaseDb {
  let remaining = times;
  return {
    path: db.path,
    close: () => db.close(),
    connection: new Proxy(db.connection, {
      get(target, property) {
        if (property === "prepare") {
          return (sql: string) => {
            if (remaining > 0 && sql.includes(match)) {
              remaining -= 1;
              throw new Error(`injected failure on ${match}`);
            }
            return target.prepare(sql);
          };
        }
        // Accessors such as `isTransaction` reject a proxy receiver, so read them on the target.
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
  };
}

describe("landCell", () => {
  it("lands two cells started in the same tick on disjoint port slices without colliding", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const a = queuedCell("factory-1", "cell-a", repo);
    const b = queuedCell("factory-1", "cell-b", repo);

    const [resultA, resultB] = await Promise.all([
      land(db, a, { basePort: 3_000, portCount: 10 }),
      land(db, b, { basePort: 4_000, portCount: 10 }),
    ]);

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

    // Each cell got its own A-24 worktree and charter, and both share the one mount row.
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

    const [resultA, resultB] = await Promise.all([
      land(db, a, { basePort: 3_000, portCount: 10 }),
      land(db, b, { basePort: 3_000, portCount: 10 }),
    ]);

    expect(resultA.ok).toBe(true);
    expect(resultB.ok).toBe(false);
    if (!resultB.ok) {
      expect(resultB.error.code).toBe("LEASE_REFUSED");
      expect(resultB.error.details["reason"]).toBe("waiting_port_slice");
    }

    expect(listLeases(db, b.id)).toEqual([]);
    expect(existsSync(worktreePathFor(repo, b.factoryId, b.id))).toBe(false);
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

  // Critical 1: the row is shared, so its first user's teardown must not take it from the second.
  it("keeps the shared mount row when the first of two cells on one factory is destroyed", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const a = queuedCell("factory-1", "cell-a", repo);
    const b = queuedCell("factory-1", "cell-b", repo);

    const [resultA, resultB] = await Promise.all([
      land(db, a, { basePort: 3_000, portCount: 10 }),
      land(db, b, { basePort: 4_000, portCount: 10 }),
    ]);
    expect(resultA.ok && resultB.ok).toBe(true);
    if (!resultA.ok || !resultB.ok) return;

    expect((await resultA.value.destroy()).ok).toBe(true);
    // A's leases and worktree are gone, but B still holds the row they share.
    expect(listLeases(db, a.id)).toEqual([]);
    expect(existsSync(resultA.value.worktree.path)).toBe(false);
    expect(listMounts(db, repo)).toHaveLength(1);
    expect(existsSync(resultB.value.worktree.path)).toBe(true);

    expect((await resultB.value.destroy()).ok).toBe(true);
    expect(listMounts(db, repo)).toEqual([]);
  });

  it("keeps the shared mount row when the last-landed cell of one factory is destroyed first", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const a = queuedCell("factory-1", "cell-a", repo);
    const b = queuedCell("factory-1", "cell-b", repo);

    const [resultA, resultB] = await Promise.all([
      land(db, a, { basePort: 3_000, portCount: 10 }),
      land(db, b, { basePort: 4_000, portCount: 10 }),
    ]);
    expect(resultA.ok && resultB.ok).toBe(true);
    if (!resultA.ok || !resultB.ok) return;

    expect((await resultB.value.destroy()).ok).toBe(true);
    expect(listMounts(db, repo)).toHaveLength(1);

    expect((await resultA.value.destroy()).ok).toBe(true);
    expect(listMounts(db, repo)).toEqual([]);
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

  // Critical 5: an empty private store makes "the package is missing" the fixture, not the host.
  // pnpm startup dominates this case; the default 5s budget is not sized for a package manager.
  it("ends the cell as CELL_SETUP_FAILED when the offline install fails", async () => {
    const repo = await newRepo({ files: ABSENT_PACKAGE_FILES });
    const db = await newDb();
    const cell = queuedCell("factory-1", "cell-1", repo);
    const isolated = await isolatedPnpm();

    const result = await land(db, cell, { basePort: 3_000, portCount: 10, ...isolated });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("LANDING_FAILED");
    expect(result.error.details["reason"]).toBe("setup_failed");
    // The cause is the missing offline dependency, not an arbitrary pnpm error.
    expect(String(result.error.details["stderr"])).toContain("ERR_PNPM_NO_OFFLINE_META");
    expect(String(result.error.details["stderr"])).toContain("mstar-offline-absent-probe");
    const exitCode = result.error.details["exitCode"];
    expect(typeof exitCode).toBe("number");
    expect(exitCode).not.toBe(0);

    const failed = result.error.details["cell"] as Cell;
    expect(failed.state).toBe("CELL_SETUP_FAILED");
    expect(failed.failureReason).toContain("setup_failed");
    expect(failed.failureReason).toContain(String(exitCode));

    // Fail-closed means nothing of the failed cell survives.
    expect(listLeases(db, cell.id)).toEqual([]);
    expect(listMounts(db, repo)).toEqual([]);
    expect(existsSync(worktreePathFor(repo, cell.factoryId, cell.id))).toBe(false);
    // Ruling: remove() deletes only the directory; the branch survives teardown.
    expect(await git(repo, ["branch", "--list", branchFor(cell.factoryId, cell.id)])).not.toBe("");
    expect(await git(repo, ["worktree", "list", "--porcelain"])).not.toContain(".worktrees");
  }, 60_000);

  // A-14 fail-closed: a lockfile that cannot be inspected must refuse the landing, never skip
  // the install and reach READY. A committed symlink loop is a real, checkout-surviving ELOOP.
  it("refuses the landing when the lockfile cannot be inspected, keeping its reservations", async () => {
    const repo = await newRepo({ files: { "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" } });
    // Replace the lockfile with a self-referential symlink and commit it, so the worktree checks
    // out an ELOOP at that path rather than a readable file.
    await rm(join(repo, "pnpm-lock.yaml"));
    await symlink("pnpm-lock.yaml", join(repo, "pnpm-lock.yaml"));
    await git(repo, ["add", "-A"]);
    await git(repo, ["commit", "-qm", "loop"]);

    const db = await newDb();
    const cell = queuedCell("factory-1", "cell-1", repo);

    const result = await land(db, cell, { basePort: 3_000, portCount: 10 });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("LANDING_FAILED");
    expect(result.error.details["reason"]).toBe("install_unverifiable");
    const failed = result.error.details["cell"] as Cell;
    expect(failed.state).toBe("CELL_SETUP_FAILED");
    expect(failed.failureReason).toBe("install_unverifiable");

    // No reservation outlives the refusal, and nothing of the failed cell is left behind.
    expect(listLeases(db, cell.id)).toEqual([]);
    expect(listMounts(db, repo)).toEqual([]);
    expect(existsSync(worktreePathFor(repo, cell.factoryId, cell.id))).toBe(false);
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

  // C1: a row this factory registered itself is a claim, not one cell's debris. A later failed
  // landing must leave it alone even though no other cell holds it.
  it("keeps an independently pre-existing mount when a later landing of the same factory fails", async () => {
    const repo = await newRepo({ files: ABSENT_PACKAGE_FILES });
    const db = await newDb();
    const mounted = mountRepo(db, { factoryId: factoryId("factory-1"), repo });
    expect(mounted.ok).toBe(true);

    const result = await land(db, queuedCell("factory-1", "cell-1", repo), await isolatedPnpm());

    expect(result.ok).toBe(false);
    expect(listMounts(db, repo)).toHaveLength(1);
    if (mounted.ok) expect(listMounts(db, repo)[0]).toEqual(mounted.value);
  }, 60_000);

  // Critical 3: a sqlite write that throws still feeds the same rollback as a refusal.
  it("rolls back every completed step when the mount registry throws", async () => {
    const repo = await newRepo();
    const real = await newDb();
    const cell = queuedCell("factory-1", "cell-1", repo);

    const result = await land(dbFailingOn(real, "INTO mounts"), cell, {
      basePort: 3_000,
      portCount: 10,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("LANDING_FAILED");
    expect(result.error.details["reason"]).toBe("mount_store_failed");
    expect(listLeases(real, cell.id)).toEqual([]);
    expect(existsSync(worktreePathFor(repo, cell.factoryId, cell.id))).toBe(false);
  });

  // Ruling: a failed add that left debris reports it and deletes nothing — this process cannot
  // prove it created any of it — so the reservations stay until an operator clears it. The
  // blocker is a foreign directory, which needs no mode bits and no privileged runner.
  it("reports a failed worktree creation's debris without deleting it", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const cell = queuedCell("factory-1", "cell-1", repo);
    const path = worktreePathFor(repo, cell.factoryId, cell.id);

    await mkdir(path, { recursive: true });
    await writeFile(join(path, "not-ours.txt"), "foreign\n");

    const result = await land(db, cell, { basePort: 3_000, portCount: 10 });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("LANDING_FAILED");
    expect(result.error.details["reason"]).toBe("worktree_create_failed");
    const failed = result.error.details["cell"] as Cell;
    expect(failed.state).toBe("CELL_SETUP_FAILED");
    // git refused the occupied path; the domain refusal is asserted, not git's wording.
    expect(String(result.error.details["residue"])).toContain(path);

    // Debris is named, never removed; the reservations outlive it.
    expect(existsSync(path)).toBe(true);
    expect(existsSync(join(path, "not-ours.txt"))).toBe(true);
    expect(listLeases(db, cell.id)).toHaveLength(2);
    expect(listMounts(db, repo)).toHaveLength(1);
    expect(result.failedLanding).toBeDefined();
  });

  // Critical 4: reservations live as long as the worktree they were taken for. An unreadable
  // directory is "present and unverifiable", so removal refuses and nothing is released.
  it("keeps the leases and mount row when the worktree cannot be inspected, and retries", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const cell = queuedCell("factory-1", "cell-1", repo);

    const result = await land(db, cell, { basePort: 3_000, portCount: 10 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const handle = result.value;
    const path = handle.worktree.path;

    // An unreadable parent makes stat(2) fail with EACCES: unverifiable, never "absent".
    const parent = worktreeRootFor(repo, cell.factoryId);
    const blocked = await (async () => {
      await chmod(parent, 0o000);
      try {
        return await handle.destroy();
      } finally {
        await chmod(parent, 0o755);
      }
    })();

    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error.details["reason"]).toBe("destroy_incomplete");
    // The reservations outlive the worktree they were taken for.
    expect(listLeases(db, cell.id)).toHaveLength(2);
    expect(listMounts(db, repo)).toHaveLength(1);
    expect(existsSync(path)).toBe(true);

    // Once the directory is readable again the retry completes; the branch is left behind.
    expect((await handle.destroy()).ok).toBe(true);
    expect(existsSync(path)).toBe(false);
    expect(listLeases(db, cell.id)).toEqual([]);
    expect(listMounts(db, repo)).toEqual([]);
    expect(await git(repo, ["branch", "--list", handle.worktree.branch])).not.toBe("");
  });

  // R4 (2nd round): the directory exists with no registration. Removing it is not this call's
  // evidence, and the branch must not go while its worktree survives.
  // Ruling: an unprovable residue is reported and the reservations stay; the operator path is
  // what clears it, after which the retry completes.
  it("reports an unprovable residue, keeps the reservations, and completes after the operator clears it", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const cell = queuedCell("factory-1", "cell-1", repo);
    const path = worktreePathFor(repo, cell.factoryId, cell.id);

    // A directory squatting on the cell's path: nothing proves this process created it.
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "stray.txt"), "not ours\n");

    const result = await land(db, cell, { basePort: 3_000, portCount: 10 });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("LANDING_FAILED");
    // Reported, not deleted, and the reservations survive the debris.
    expect(String(result.error.details["rollback"])).toContain("unprovable residue");
    expect(existsSync(path)).toBe(true);
    expect(listLeases(db, cell.id)).toHaveLength(2);
    expect(listMounts(db, repo)).toHaveLength(1);

    expect(result.failedLanding).toBeDefined();
    if (result.failedLanding === undefined) return;
    // Retry refuses while the debris stands, so nothing is released under it.
    const stuck = await result.failedLanding.retry();
    expect(stuck.ok).toBe(false);
    expect(listLeases(db, cell.id)).toHaveLength(2);

    // The explicit operator path clears it; then the retry releases the reservations.
    // Only an attempt that reached the worktree step may clear that path.
    expect(result.failedLanding.clearResidue).toBeDefined();
    if (result.failedLanding.clearResidue === undefined) return;
    const cleared = await result.failedLanding.clearResidue();
    expect(JSON.stringify(cleared)).toContain('"ok":true');
    expect(existsSync(path)).toBe(false);
    expect((await result.failedLanding.retry()).ok).toBe(true);
    expect(listLeases(db, cell.id)).toEqual([]);
    expect(listMounts(db, repo)).toEqual([]);
  });

  it("refuses to delete the branch when the directory survives without a registration", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const cell = queuedCell("factory-1", "cell-1", repo);

    const result = await land(db, cell, { basePort: 3_000, portCount: 10 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const handle = result.value;
    const path = handle.worktree.path;

    // A user prunes the registration but keeps the directory.
    expect((await runGitFor(repo, ["worktree", "unlock", path])).ok).toBe(true);
    await rm(join(repo, ".git", "worktrees", basename(path)), { recursive: true, force: true });

    const blocked = await handle.destroy();
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.error.details["reason"]).toBe("destroy_incomplete");
      expect(String(blocked.error.details["failure"])).toContain("without a registration");
    }
    expect(existsSync(path)).toBe(true);
    expect(await git(repo, ["branch", "--list", handle.worktree.branch])).not.toBe("");
    expect(listLeases(db, cell.id)).toHaveLength(2);
    expect(listMounts(db, repo)).toHaveLength(1);
  });

  // R4 / Important: worktree removal succeeds, a later inverse fails, and the retry completes.
  it("resumes teardown when a lease release fails after the worktree is gone", async () => {
    const repo = await newRepo();
    const real = await newDb();
    const cell = queuedCell("factory-1", "cell-1", repo);

    // Fail the first lease release only: the retry runs against the same (now healthy) store.
    const result = await land(dbFailingOn(real, "UPDATE leases SET expires_at", 1), cell, {
      basePort: 3_000,
      portCount: 10,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const handle = result.value;

    // The worktree inverse completes, then the mount and lease inverses hit the injected fault.
    const blocked = await handle.destroy();
    expect(blocked.ok).toBe(false);
    expect(existsSync(handle.worktree.path)).toBe(false);
    expect(listLeases(real, cell.id)).toHaveLength(2);

    // The popped stack left only the lease releases; a clean handle finishes them.
    const retry = await handle.destroy();
    expect(retry.ok).toBe(true);
    expect(listLeases(real, cell.id)).toEqual([]);
    expect(listMounts(real, repo)).toEqual([]);
  });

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
    // Ruling: teardown keeps the branch; only the operator path deletes it.
    expect(await git(repo, ["branch", "--list", handle.worktree.branch])).not.toBe("");
    expect(listMounts(db, repo)).toEqual([]);
    expect(listLeases(db, cell.id)).toEqual([]);
  });

  // Important 6: the lease really is released by another connection before teardown.
  it("completes teardown after another connection released one of its leases", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const cell = queuedCell("factory-1", "cell-1", repo);

    const result = await land(db, cell, { basePort: 3_000, portCount: 10 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const handle = result.value;

    const portLease = handle.leases.find((lease) => lease.kind === "port_slice");
    expect(portLease).toBeDefined();
    if (portLease === undefined) return;

    // A second connection over the same file: the release happens outside this handle's stack.
    const other = new DatabaseSync(db.path);
    try {
      const { changes } = other
        .prepare("UPDATE leases SET expires_at = ? WHERE lease_id = ?")
        .run("1970-01-01T00:00:00.000Z", portLease.leaseId);
      expect(Number(changes)).toBe(1);
    } finally {
      other.close();
    }
    expect(listLeases(db, cell.id).map((lease) => lease.kind)).toEqual(["slot"]);

    const destroyed = await handle.destroy();
    expect(destroyed.ok).toBe(true);
    expect(listLeases(db, cell.id)).toEqual([]);
    expect(listMounts(db, repo)).toEqual([]);
  });
});

describe("worktree ownership", () => {
  it("leaves a live foreign worktree alone and reports it as residue", async () => {
    const repo = await newRepo();
    const factory = factoryId("factory-1");
    const cell = cellId("cell-1");

    const winner = await createWorktree({ repo, factoryId: factory, cellId: cell, baseRef: "HEAD" });
    expect(winner.ok).toBe(true);
    if (!winner.ok) return;

    // A second call for the same cell: nothing is deleted or cleaned on its behalf.
    const loser = await createWorktree({ repo, factoryId: factory, cellId: cell, baseRef: "HEAD" });
    expect(loser.ok).toBe(false);
    if (!loser.ok) {
      expect(loser.error.details["reason"]).toBe("worktree_exists");
      expect(loser.error.details["residue"]).toBeUndefined();
    }

    expect(existsSync(winner.value.path)).toBe(true);
    expect(await git(repo, ["branch", "--list", winner.value.branch])).not.toBe("");
    expect(await git(repo, ["worktree", "list", "--porcelain"])).toContain(
      "locked mstar-factory:factory-1/cell-1\n",
    );
    expect((await winner.value.remove()).ok).toBe(true);
  });

  // Ruling 2: an inspection that fails is "present and unverifiable", never "absent".
  it("reports residue_unverifiable for a cell directory it cannot inspect", async () => {
    const repo = await newRepo();
    const factory = factoryId("factory-1");
    const cell = cellId("cell-1");
    const path = worktreePathFor(repo, factory, cell);

    await mkdir(path, { recursive: true });
    const parent = worktreeRootFor(repo, factory);
    await chmod(parent, 0o000);
    try {
      const residue = await residueAt(repo, factory, cell);
      expect(residue).toContain("residue_unverifiable");
      // Refused, not silently absent: nothing may treat this as "nothing left".
      const created = await createWorktree({ repo, factoryId: factory, cellId: cell, baseRef: "HEAD" });
      expect(created.ok).toBe(false);
    } finally {
      await chmod(parent, 0o755);
    }
    expect(existsSync(path)).toBe(true);
  });

  it("reports residue_unverifiable when registrations or branches cannot be listed", async () => {
    const factory = factoryId("factory-1");
    const cell = cellId("cell-1");

    // Not a repository: `git worktree list` and `git branch --list` both fail. A failed
    // inspection must never read as "nothing left".
    const residue = await residueAt(join(tmpdir(), "mstar-not-a-repo"), factory, cell);
    expect(residue).toContain("residue_unverifiable");
  });

  it("reports a pre-existing branch and directory as residue without deleting either", async () => {
    const repo = await newRepo();
    const factory = factoryId("factory-1");
    const cell = cellId("cell-1");
    const path = worktreePathFor(repo, factory, cell);

    // Neither resource belongs to this process: a real pre-existing branch on the cell's derived
    // name, and a directory squatting on the cell path.
    await git(repo, ["branch", branchFor(factory, cell), "HEAD"]);
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "stray.txt"), "not ours\n");

    const created = await createWorktree({ repo, factoryId: factory, cellId: cell, baseRef: "HEAD" });
    expect(created.ok).toBe(false);
    if (!created.ok) expect(typeof created.error.details["residue"]).toBe("string");

    expect(existsSync(path)).toBe(true);
    expect(await git(repo, ["branch", "--list", branchFor(factory, cell)])).not.toBe("");
    // The operator path is the only thing that may delete it, and only once the cell is cleared.
    expect((await cleanWorktreeResidue({ repo, factoryId: factory, cellId: cell })).ok).toBe(true);
    expect(existsSync(path)).toBe(false);
    expect(await git(repo, ["branch", "--list", branchFor(factory, cell)])).toBe("");
  });
});

describe("mount registry", () => {
  // R1/R2 (2nd round): two attempts for the same cell are serialized by the attempt token.
  it("refuses a second attempt's hold on a cell another attempt holds", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const cell = { factoryId: factoryId("factory-1"), repoPath: repo, cellId: cellId("cell-1") };

    expect(holdMount(db, { ...cell, attemptId: "winner" }).ok).toBe(true);

    const loser = holdMount(db, { ...cell, attemptId: "loser" });
    expect(loser.ok).toBe(false);
    if (!loser.ok) {
      expect(loser.error.details["reason"]).toBe("mount_attempt_conflict");
      expect(loser.error.details["holder"]).toBe("winner");
    }
    // The winner's hold is untouched, and releasing as the loser cannot strip it.
    expect(releaseMount(db, { ...cell, attemptId: "loser" }).ok).toBe(true);
    expect(listMounts(db, repo)).toHaveLength(1);

    expect(releaseMount(db, { ...cell, attemptId: "winner" }).ok).toBe(true);
    expect(listMounts(db, repo)).toEqual([]);
  });

  it("serializes same-cell attempts across two connections", async () => {
    const repo = await newRepo();
    const stateDir = await mkdtemp(join(tmpdir(), "mstar-land-state-"));
    stateDirs.push(stateDir);
    const first = openLeaseDb(stateDir);
    const second = openLeaseDb(stateDir);
    dbs.push(first, second);
    const cell = { factoryId: factoryId("factory-1"), repoPath: repo, cellId: cellId("cell-1") };

    expect(holdMount(first, { ...cell, attemptId: "attempt-a" }).ok).toBe(true);
    const fromSecond = holdMount(second, { ...cell, attemptId: "attempt-b" });
    expect(fromSecond.ok).toBe(false);
    if (!fromSecond.ok) expect(fromSecond.error.details["holder"]).toBe("attempt-a");

    // The losing connection cannot remove the row the winning attempt still holds.
    expect(releaseMount(second, { ...cell, attemptId: "attempt-b" }).ok).toBe(true);
    expect(listMounts(first, repo)).toHaveLength(1);
  });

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

  it("keeps the row while another cell holds it and removes it with the last holder", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const one = {
      factoryId: factoryId("factory-1"),
      repoPath: repo,
      cellId: cellId("cell-1"),
      attemptId: "attempt-1",
    };
    const two = { ...one, cellId: cellId("cell-2"), attemptId: "attempt-2" };

    expect(holdMount(db, one).ok).toBe(true);
    expect(holdMount(db, two).ok).toBe(true);

    expect(releaseMount(db, one).ok).toBe(true);
    expect(listMounts(db, repo)).toHaveLength(1);

    expect(releaseMount(db, two).ok).toBe(true);
    expect(listMounts(db, repo)).toEqual([]);
  });

  it("keeps a row this factory registered durably after its only cell releases", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const use = {
      factoryId: factoryId("factory-1"),
      repoPath: repo,
      cellId: cellId("cell-1"),
      attemptId: "attempt-1",
    };

    expect(mountRepo(db, { factoryId: use.factoryId, repo }).ok).toBe(true);
    expect(holdMount(db, use).ok).toBe(true);
    expect(releaseMount(db, use).ok).toBe(true);

    expect(listMounts(db, repo)).toHaveLength(1);
  });

  it("refuses unmountRepo while a cell still holds the mount and names the holders", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const use = {
      factoryId: factoryId("factory-1"),
      repoPath: repo,
      cellId: cellId("cell-1"),
      attemptId: "attempt-1",
    };
    expect(mountRepo(db, { factoryId: use.factoryId, repo }).ok).toBe(true);
    expect(holdMount(db, use).ok).toBe(true);

    const refused = unmountRepo(db, use.factoryId, repo);
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error.details["reason"]).toBe("mount_in_use");
      expect(refused.error.details["holders"]).toEqual([use.cellId]);
    }
    // The shared resource and its hold both survive the refusal.
    expect(listMounts(db, repo)).toHaveLength(1);

    expect(releaseMount(db, use).ok).toBe(true);
    expect(unmountRepo(db, use.factoryId, repo).ok).toBe(true);
    expect(listMounts(db, repo)).toEqual([]);
  });

  it("removes only this factory's registration and refuses an absent one", async () => {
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

  it("keeps one row and both holders when two connections hold the same mount", async () => {
    const repo = await newRepo();
    const stateDir = await mkdtemp(join(tmpdir(), "mstar-land-state-"));
    stateDirs.push(stateDir);
    const first = openLeaseDb(stateDir);
    const second = openLeaseDb(stateDir);
    dbs.push(first, second);
    const factory = factoryId("factory-1");

    expect(
      holdMount(first, {
        factoryId: factory,
        repoPath: repo,
        cellId: cellId("cell-1"),
        attemptId: "attempt-1",
      }).ok,
    ).toBe(true);
    expect(
      holdMount(second, {
        factoryId: factory,
        repoPath: repo,
        cellId: cellId("cell-2"),
        attemptId: "attempt-2",
      }).ok,
    ).toBe(true);

    // One row for the factory+repository pair, two holders, seen from either connection.
    expect(listMounts(first, repo)).toHaveLength(1);
    expect(listMounts(second, repo)).toHaveLength(1);
  });

  it("leaves no row when the hold write fails inside the mount transaction", async () => {
    const repo = await newRepo();
    const real = await newDb();

    const result = holdMount(dbFailingOn(real, "INSERT INTO mount_holds"), {
      factoryId: factoryId("factory-1"),
      repoPath: repo,
      cellId: cellId("cell-1"),
      attemptId: "attempt-1",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.details["reason"]).toBe("mount_store_failed");
    // The row insert and the hold write commit together, so the row is not left behind.
    expect(listMounts(real, repo)).toEqual([]);
  });

  it("keeps a pre-existing row when this landing's hold write fails", async () => {
    const repo = await newRepo();
    const real = await newDb();
    const mounted = mountRepo(real, { factoryId: factoryId("factory-1"), repo });
    expect(mounted.ok).toBe(true);

    const result = holdMount(dbFailingOn(real, "INSERT INTO mount_holds"), {
      factoryId: factoryId("factory-1"),
      repoPath: repo,
      cellId: cellId("cell-1"),
      attemptId: "attempt-1",
    });

    expect(result.ok).toBe(false);
    expect(listMounts(real, repo)).toHaveLength(1);
    if (mounted.ok) expect(listMounts(real, repo)[0]).toEqual(mounted.value);
  });

  it("settles a repeated release as done", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const use = {
      factoryId: factoryId("factory-1"),
      repoPath: repo,
      cellId: cellId("cell-1"),
      attemptId: "attempt-1",
    };
    expect(holdMount(db, use).ok).toBe(true);
    expect(releaseMount(db, use).ok).toBe(true);
    expect(releaseMount(db, use).ok).toBe(true);
    expect(listMounts(db, repo)).toEqual([]);
  });
});

describe("QC fix round", () => {
  // A: ids become path segments, so a traversal-bearing id is refused at construction.
  it("refuses ids that could move the A-24 path segment", () => {
    for (const bad of ["", ".", "..", "../..", "a/b", "a\\b", "a\0b", "../../etc"]) {
      expect(() => cellId(bad)).toThrow();
      expect(() => factoryId(bad)).toThrow();
    }
    expect(() => factoryId(42 as unknown as string)).toThrow();
    expect(() => cellId(null as unknown as string)).toThrow();
    expect(String(cellId("cell-1"))).toBe("cell-1");
  });

  // A: the anchor is derived from the repo alone, and the target must be exactly
  // <anchor>/<fid>/<cid>. Constructor-bypassing ids are refused before any git or rm.
  it("refuses constructor-bypassing ids before any git or rm", async () => {
    const repo = await newRepo();
    const gitBefore = await git(repo, ["worktree", "list", "--porcelain"]);

    for (const factory of ["..", "../../..", "a/b"] as const) {
      const cleaned = await cleanWorktreeResidue({
        repo,
        factoryId: factory as never,
        cellId: cellId("cell-1"),
      });
      expect(cleaned.ok).toBe(false);
      if (!cleaned.ok) expect(cleaned.error.details["reason"]).toBe("id_invalid");

      const created = await createWorktree({
        repo,
        factoryId: factory as never,
        cellId: cellId("cell-1"),
        baseRef: "HEAD",
      });
      expect(created.ok).toBe(false);
      if (!created.ok) expect(created.error.details["reason"]).toBe("id_invalid");
    }

    // `cellId("factory")` is a legal segment but not a cell under any factory: the anchor proof
    // still accepts it (it IS <anchor>/<fid>/factory), so what matters is that the *root* never
    // moved. Assert the anchor itself is repo-derived and stable.
    expect(factoryAnchorFor(repo)).toBe(`${repo}.worktrees/factory`);
    expect(factoryAnchorFor(`${repo}/`)).toBe(`${repo}.worktrees/factory`);

    // Nothing ran: no registration, no directory, no branch outside the factory.
    expect(await git(repo, ["worktree", "list", "--porcelain"])).toBe(gitBefore);
    expect(existsSync(`${repo}.worktrees`)).toBe(false);
    expect(existsSync(repo)).toBe(true);
  });

  // B: an attempt refused at the same-cell mount guard gets no destructive callback, and the
  // winner's checkout, branch and mount survive any use of that failure.
  it("gives no destructive authority to an attempt refused at the mount guard", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const cell = queuedCell("factory-1", "cell-1", repo);

    const winner = await land(db, cell, {});
    expect(winner.ok).toBe(true);
    if (!winner.ok) return;

    const loser = await land(db, cell, {});
    expect(loser.ok).toBe(false);
    if (loser.ok) return;
    expect(loser.error.details["reason"]).toBe("mount_attempt_conflict");
    expect(loser.failedLanding.clearResidue).toBeUndefined();

    expect(existsSync(winner.value.worktree.path)).toBe(true);
    expect(await git(repo, ["branch", "--list", winner.value.worktree.branch])).not.toBe("");
    expect(listMounts(db, repo)).toHaveLength(1);
    expect((await winner.value.destroy()).ok).toBe(true);
  });

  // C: a cell cannot reach READY while the reservations that admit it have expired. The lease is
  // expired out from under the landing by a second connection — the same state a slow install
  // produces, with no timing dependence.
  it("never reaches READY once its reservation is gone", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const cell = queuedCell("factory-1", "cell-1", repo);

    const result = await land(db, cell, {
      basePort: 3_000,
      portCount: 10,
      beforeReady: () => {
        const rival = new DatabaseSync(db.path);
        try {
          rival.exec("UPDATE leases SET expires_at = '1970-01-01T00:00:00.000Z'");
        } finally {
          rival.close();
        }
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.details["reason"]).toBe("lease_expired_before_ready");
    expect(listLeases(db, cell.id)).toEqual([]);
    expect(listMounts(db, repo)).toEqual([]);
    expect(existsSync(worktreePathFor(repo, cell.factoryId, cell.id))).toBe(false);
  }, 60_000);

  // 2: the callback is one-shot and bound to the directory this attempt created.
  it("refuses a stale residue callback once the cell has been re-landed", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const cell = queuedCell("factory-1", "cell-1", repo);
    const path = worktreePathFor(repo, cell.factoryId, cell.id);

    // Fail the landing with a directory and a registration it cannot prove it made.
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "stray.txt"), "not ours\n");
    const failed = await land(db, cell, { basePort: 3_000, portCount: 10 });
    expect(failed.ok).toBe(false);
    if (failed.ok) return;
    const callback = failed.failedLanding.clearResidue;
    expect(callback).toBeDefined();
    if (callback === undefined) return;

    // Clear it, retry to completion, then re-land the same cell: a fresh directory now exists.
    expect((await callback()).ok).toBe(true);
    expect((await failed.failedLanding.retry()).ok).toBe(true);
    const relanded = await land(db, cell, { basePort: 3_000, portCount: 10 });
    expect(relanded.ok).toBe(true);
    if (!relanded.ok) return;

    // The old callback is consumed: it cannot delete the new checkout or its branch.
    const stale = await callback();
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.details["reason"]).toBe("residue_already_cleared");
    expect(existsSync(relanded.value.worktree.path)).toBe(true);
    expect(await git(repo, ["branch", "--list", relanded.value.worktree.branch])).not.toBe("");
    expect((await relanded.value.destroy()).ok).toBe(true);
  }, 60_000);

  // 4: a throw from the test seam is a landing fault and must unwind, not escape.
  it("unwinds when the pre-READY seam throws, keeping no reservations", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const cell = queuedCell("factory-1", "cell-1", repo);

    const result = await land(db, cell, {
      basePort: 3_000,
      portCount: 10,
      beforeReady: () => {
        throw new Error("seam failure");
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("LANDING_FAILED");
    expect(listLeases(db, cell.id)).toEqual([]);
    expect(listMounts(db, repo)).toEqual([]);
    expect(existsSync(worktreePathFor(repo, cell.factoryId, cell.id))).toBe(false);
  });

  // 5: the rm failure inside the operator path is a typed refusal.
  it("reports residue_remove_failed when the residue directory cannot be removed", async () => {
    const repo = await newRepo();
    const factory = factoryId("factory-1");
    const cell = cellId("cell-1");
    const path = worktreePathFor(repo, factory, cell);

    await mkdir(path, { recursive: true });
    await writeFile(join(path, "stray.txt"), "x\n");
    // A non-empty directory that cannot be entered makes the recursive delete fail.
    await chmod(path, 0o000);
    try {
      const cleaned = await cleanWorktreeResidue({ repo, factoryId: factory, cellId: cell });
      // Either the delete fails (typed) or the runner ignored the mode and it succeeded; the
      // typed path is what this asserts when the platform honours mode bits.
      if (!cleaned.ok) expect(cleaned.error.details["reason"]).toBe("residue_remove_failed");
    } finally {
      await chmod(path, 0o755);
      await rm(path, { recursive: true, force: true });
    }
  });

  // D: two concurrent destroy() calls must produce one set of releases and truthful results.
  it("serializes concurrent destroy() calls onto one unwind", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const cell = queuedCell("factory-1", "cell-1", repo);

    const result = await land(db, cell, { basePort: 3_000, portCount: 10 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const [first, second] = await Promise.all([result.value.destroy(), result.value.destroy()]);

    // Both callers report the same truthful outcome, and the releases happened once.
    expect([first.ok, second.ok]).toEqual([true, true]);
    expect(listLeases(db, cell.id)).toEqual([]);
    expect(listMounts(db, repo)).toEqual([]);
    expect(existsSync(result.value.worktree.path)).toBe(false);
  });

  // 1: an *unconsumed* stale callback must refuse on its first call. The proof (identity,
  // anchor) has to run before the registration is unlocked or removed.
  it("refuses an unconsumed stale callback without touching the re-landed checkout", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const cell = queuedCell("factory-1", "cell-1", repo);
    const path = worktreePathFor(repo, cell.factoryId, cell.id);

    // Landing A fails with debris it cannot prove: a directory + a registration.
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "stray.txt"), "not ours\n");
    const failedA = await land(db, cell, { basePort: 3_000, portCount: 10 });
    expect(failedA.ok).toBe(false);
    if (failedA.ok) return;
    const stale = failedA.failedLanding.clearResidue;
    expect(stale).toBeDefined();
    if (stale === undefined) return;

    // Clear and land cell C for real: a fresh directory with a different identity.
    expect((await stale()).ok).toBe(true);
    expect((await failedA.failedLanding.retry()).ok).toBe(true);
    const landedC = await land(db, cell, { basePort: 3_000, portCount: 10 });
    expect(landedC.ok).toBe(true);
    if (!landedC.ok) return;
    expect(landedC.value.worktree.identity).not.toEqual(undefined);

    // A's callback was consumed by the clear above; a second, *unused* callback is the case the
    // reviewer named. Build one from a second failed landing that never cleared.
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "again.txt"), "debris\n");
    const failedB = await land(db, cell, { basePort: 3_000, portCount: 10 });
    if (!failedB.ok && failedB.failedLanding.clearResidue !== undefined) {
      // Whatever it reports, the live checkout must survive the call.
      const refused = await failedB.failedLanding.clearResidue();
      expect(refused.ok).toBe(false);
    }

    // C's worktree and branch are intact.
    expect(existsSync(landedC.value.worktree.path)).toBe(true);
    expect(await git(repo, ["branch", "--list", landedC.value.worktree.branch])).not.toBe("");
    expect((await landedC.value.destroy()).ok).toBe(true);
  }, 60_000);

  // 1 (direct): the operator path itself refuses a foreign identity before deleting anything.
  it("refuses cleanWorktreeResidue before unlocking when the identity differs", async () => {
    const repo = await newRepo();
    const factory = factoryId("factory-1");
    const cell = cellId("cell-1");

    const landed = await createWorktree({ repo, factoryId: factory, cellId: cell, baseRef: "HEAD" });
    expect(landed.ok).toBe(true);
    if (!landed.ok) return;

    const foreign = {
      dev: landed.value.identity.dev + 1,
      ino: landed.value.identity.ino + 1,
      birthtimeMs: landed.value.identity.birthtimeMs,
    };
    const refused = await cleanWorktreeResidue({ repo, factoryId: factory, cellId: cell, expect: foreign });

    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.details["reason"]).toBe("residue_not_owned");
    // Nothing was unlocked or removed on the way to the refusal.
    expect(existsSync(landed.value.path)).toBe(true);
    expect(await git(repo, ["worktree", "list", "--porcelain"])).toContain(
      "locked mstar-factory:factory-1/cell-1",
    );
    expect(await git(repo, ["branch", "--list", landed.value.branch])).not.toBe("");
  });

  // 2: READY requires a remaining margin, so a TTL shorter than it never publishes.
  it("never reaches READY on a reservation shorter than the READY margin", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const cell = queuedCell("factory-1", "cell-1", repo);
    const isolated = await isolatedPnpm();

    const result = await land(db, cell, {
      // Below READY_LEASE_MARGIN_MS: the reservation cannot be proven with that much left.
      ttlMs: 200,
      basePort: 3_000,
      portCount: 10,
      ...isolated,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.details["reason"]).toBe("lease_expired_before_ready");
    expect(listLeases(db, cell.id)).toEqual([]);
    expect(listMounts(db, repo)).toEqual([]);
  }, 60_000);

  // 3: destroy() runs through the same single-flight unwind as retry(), so a racing call joins
  // the running teardown instead of starting a second pass over the stack.
  it("routes destroy() through the shared single-flight unwind", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const cell = queuedCell("factory-1", "cell-1", repo);

    const result = await land(db, cell, { basePort: 3_000, portCount: 10 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // Start one teardown and observe the shared flag while it is still running.
    const running = result.value.destroy();
    expect(result.value.teardownInFlight()).toBe(true);

    // A second caller joins the same unwind rather than starting its own.
    const joined = await result.value.destroy();
    const first = await running;

    expect([first.ok, joined.ok]).toEqual([true, true]);
    expect(result.value.teardownInFlight()).toBe(false);
    expect(listLeases(db, cell.id)).toEqual([]);
    expect(listMounts(db, repo)).toEqual([]);
  });

  // QC3 F-004: overlapping writers, not sequential calls.
  it("contends a rival writer at the mount transaction boundary", async () => {
    const repo = await newRepo();
    const stateDir = await mkdtemp(join(tmpdir(), "mstar-race-"));
    stateDirs.push(stateDir);
    const db = openLeaseDb(stateDir);
    const rival = new DatabaseSync(db.path);
    dbs.push(db);
    dbs.push({ path: db.path, close: () => rival.close(), connection: rival as never });

    rival.exec("PRAGMA busy_timeout = 10");
    rival.exec("BEGIN IMMEDIATE");
    // The writer under test must not wait the carrier's full 5 s before refusing.
    db.connection.exec("PRAGMA busy_timeout = 10");
    try {
      const blocked = holdMount(db, {
        factoryId: factoryId("factory-1"),
        repoPath: repo,
        cellId: cellId("cell-1"),
        attemptId: "attempt-1",
      });
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) expect(blocked.error.details["reason"]).toBe("mount_store_failed");
    } finally {
      rival.exec("ROLLBACK");
    }

    expect(
      holdMount(db, {
        factoryId: factoryId("factory-1"),
        repoPath: repo,
        cellId: cellId("cell-1"),
        attemptId: "attempt-1",
      }).ok,
    ).toBe(true);
    expect(listMounts(db, repo)).toHaveLength(1);
  });

  // E: a checked-in dangling lockfile entry is unusable, not absent.
  it("fails closed on a dangling lockfile entry instead of skipping the install", async () => {
    const repo = await newRepo();
    await symlink("no-such-lockfile", join(repo, "pnpm-lock.yaml"));
    await git(repo, ["add", "-A"]);
    await git(repo, ["commit", "-qm", "dangling"]);

    const db = await newDb();
    const cell = queuedCell("factory-1", "cell-1", repo);

    const result = await land(db, cell, { basePort: 3_000, portCount: 10 });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.details["reason"]).toBe("install_unverifiable");
    expect(listLeases(db, cell.id)).toEqual([]);
    expect(listMounts(db, repo)).toEqual([]);
  }, 60_000);

  // E: the charter guard is evaluated in the destination checkout, where the charter lands.
  it("checks the ignore rule in the destination worktree, not the source checkout", async () => {
    const repo = await newRepo();
    const db = await newDb();
    const branch = branchFor(factoryId("factory-1"), cellId("cell-1"));

    // An existing cell branch whose own .gitignore does NOT cover .mstar/, while the source does.
    const scratch = await mkdtemp(join(tmpdir(), "mstar-branch-"));
    repos.push(scratch);
    await git(repo, ["worktree", "add", "-q", "-b", branch, scratch, "HEAD"]);
    await writeFile(join(scratch, ".gitignore"), "node_modules/\n");
    await git(scratch, ["add", "-A"]);
    await git(scratch, ["commit", "-qm", "no mstar rule on this branch"]);
    await git(repo, ["worktree", "remove", "--force", scratch]);
    expect(await git(repo, ["show", `${branch}:.gitignore`])).toBe("node_modules/\n");

    const landingCell = queuedCell("factory-1", "cell-1", repo);
    const result = await land(db, landingCell, {});

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.details["reason"]).toBe("gitignore_missing_mstar");
    expect(listLeases(db, landingCell.id)).toEqual([]);
  }, 60_000);
});
