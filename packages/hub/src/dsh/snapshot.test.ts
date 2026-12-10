import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, closeSync, constants, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { basename, dirname, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { baselineViolations } from "./guard.ts";
import { awaitTreeGone } from "./process.ts";
import { DSH_PIN } from "./pin.ts";
import {
  acquireLock,
  checkEvidenceDir,
  clearEvidence,
  containedDestinations,
  evidenceLockPath,
  hasParentSegment,
  homeIdentity,
  HomeOpenError,
  materializeConsoleProfile,
  resolveEvidenceDir,
  TargetInvalidError,
  formatPublishResult,
  GENERATION_FILES,
  loadGeneration,
  lockPath,
  lockRoot,
  openHome,
  publishCandidate,
  publishSnapshots,
  recoverSnapshots,
  releaseLock,
  releaseRoot,
  removeRoot,
  SnapshotGenerationError,
  snapshotsLockPath,
  withSnapshotsLock,
  writeAtomic,
  type Generation,
} from "./snapshot.ts";

let base: string;
let lockRootDir: string;
let previousLockDir: string | undefined;
const createdLockRoots: string[] = [];

/** Mode restrictions do not deny a root process; cases that rely on one are skipped, never passed. */
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

/** An isolated lock root for one case; never the production `~/.cache/mstar`. */
function lockDir(): string {
  const dir = mkdtempSync(join(os.tmpdir(), "mstar-locks-"));
  createdLockRoots.push(dir);
  return dir;
}

beforeEach(() => {
  base = mkdtempSync(join(os.tmpdir(), "dsh-snapshot-"));
  lockRootDir = mkdtempSync(join(os.tmpdir(), "mstar-locks-"));
  previousLockDir = process.env["MSTAR_LOCK_DIR"];
  process.env["MSTAR_LOCK_DIR"] = lockRootDir;
});

afterEach(() => {
  // Owner-safe: only this test's isolated lock roots are removed, never the production ~/.cache/mstar.
  for (const dir of createdLockRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
  rmSync(lockRootDir, { recursive: true, force: true });
  if (previousLockDir === undefined) delete process.env["MSTAR_LOCK_DIR"];
  else process.env["MSTAR_LOCK_DIR"] = previousLockDir;
  rmSync(base, { recursive: true, force: true });
});

const generation = (tag: string): Generation =>
  Object.fromEntries(GENERATION_FILES.map((name) => [name, `${name}:${tag}\n`])) as Generation;

const current = (name: (typeof GENERATION_FILES)[number]): string => readFileSync(join(base, "snapshots", name), "utf8");

/** A schema-valid candidate generation: the publication gate parses every candidate text. */
const CANDIDATE_ROWS: Readonly<Record<"headless" | "sdk" | "console", readonly string[]>> = {
  headless: [
    "credentials",
    "authorization",
    "deepseek-account",
    "agent-preset-registry",
    "tool-bash",
    "tool-pwsh",
    "tool-fs",
    "tool-fs-search",
    "tool-subagent",
    "tool-subagent-control",
    "tool-subagent-fork",
    "tool-workflow",
  ],
  sdk: [
    "credentials",
    "authorization",
    "deepseek-account",
    "agent-preset-registry",
    "tool-bash",
    "tool-pwsh",
    "tool-fs",
    "tool-fs-search",
    "tool-subagent",
    "tool-subagent-control",
    "tool-subagent-fork",
    "tool-workflow",
    "sdk-app-startup",
  ],
  console: ["credentials", "authorization", "webserver", "deepseek-account", "factory-console-signin"],
};

const pinned = (name: string): string => {
  if (name === "sdk-closure.json") {
    return `${JSON.stringify(
      { pin: DSH_PIN.version, rows: [{ id: "sdk-app-startup", disposition: "required-enabled", source: "A-11" }] },
      null,
      2,
    )}\n`;
  }
  const profile = name.replace(/\.json$/, "") as "headless" | "sdk" | "console";
  return `${JSON.stringify(
    { $snapshot: { pin: DSH_PIN.version, profile }, config: CANDIDATE_ROWS[profile].map((id) => ({ id })) },
    null,
    2,
  )}\n`;
};

/** An evidence directory: the report it carries, and the candidate files under `candidate/`. */
function evidence(
  report: unknown,
  files: readonly string[] = GENERATION_FILES,
  pin: (name: string) => string = pinned,
): string {
  const dir = join(base, "evidence");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "phase0-report.json"), `${JSON.stringify(report)}\n`);
  mkdirSync(join(dir, "candidate"), { recursive: true });
  for (const name of files) writeFileSync(join(dir, "candidate", name), pin(name));
  return dir;
}

const validReport = { go: true, candidate: { complete: true, files: [...GENERATION_FILES] } };

/** A rename seam that fails the pairs its predicate rejects. */
const ioFailing = (reject: (from: string, to: string, index: number) => boolean) => {
  let index = 0;
  return {
    rename: (from: string, to: string): void => {
      index++;
      if (reject(from.replace(/^.*\//, ""), to.replace(/^.*\//, ""), index)) throw new Error("EIO");
      renameSync(from, to);
    },
  };
};

const fourNames = [...GENERATION_FILES].sort();

describe("writeAtomic", () => {
  it("refuses a pre-existing leaf temporary symlink and leaves the target untouched", () => {
    const dir = join(base, "out");
    const outside = join(base, "outside.txt");
    mkdirSync(dir);
    writeFileSync(outside, "safe");
    symlinkSync(outside, join(dir, "x.json.tmp"));

    expect(() => writeAtomic(dir, "x.json", "secret")).toThrow();

    expect(readFileSync(outside, "utf8")).toBe("safe");
    expect(existsSync(join(dir, "x.json"))).toBe(false);
  });

  it("leaves no temporary file when the rename fails", () => {
    const dir = join(base, "out");
    mkdirSync(dir);
    mkdirSync(join(dir, "x.json")); // a directory cannot be replaced by a file rename

    expect(() => writeAtomic(dir, "x.json", "x")).toThrow();

    expect(readdirSync(dir)).toEqual(["x.json"]);
  });

  it("leaves a temp path a concurrent writer created after its rename", async () => {
    const dir = join(base, "out");
    mkdirSync(dir);
    // The mock must be installed before the module under test loads, so a static import cannot
    // stand in for this one: the seam places the concurrent writer inside the rename itself.
    vi.resetModules();
    vi.doMock("node:fs", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs")>();
      return {
        ...actual,
        // The rename consumed our temp, so whatever appears at that pathname next is not ours.
        renameSync: (from: string, to: string) => {
          actual.renameSync(from, to);
          actual.writeFileSync(from, "concurrent");
        },
      };
    });
    try {
      const atomic = await import("./snapshot.ts");
      atomic.writeAtomic(dir, "x.json", "ours");

      expect(readFileSync(join(dir, "x.json"), "utf8")).toBe("ours");
      expect(readFileSync(join(dir, "x.json.tmp"), "utf8")).toBe("concurrent");
    } finally {
      vi.doUnmock("node:fs");
      vi.resetModules();
    }
  });
});

describe("publishSnapshots", () => {
  it("publishes a fresh generation as exactly the four files", () => {
    expect(publishSnapshots(generation("a"), { base })).toEqual({ ok: true });

    expect(readdirSync(join(base, "snapshots")).sort()).toEqual(fourNames);
    expect(existsSync(join(base, "snapshots.staging"))).toBe(false);
    expect(existsSync(join(base, "snapshots.backup"))).toBe(false);
    expect(current("sdk.json")).toBe("sdk.json:a\n");
  });

  it("replaces an existing generation whole", () => {
    publishSnapshots(generation("a"), { base });
    publishSnapshots(generation("b"), { base });

    expect(current("headless.json")).toBe("headless.json:b\n");
    expect(current("sdk-closure.json")).toBe("sdk-closure.json:b\n");
    expect(existsSync(join(base, "snapshots.backup"))).toBe(false);
  });

  it("refuses an incomplete staging and leaves the current generation untouched", () => {
    publishSnapshots(generation("old"), { base });
    const io = {
      writeFile: (dir: string, name: string, content: string): void => {
        if (name !== "console.json") writeAtomic(dir, name, content);
      },
    };

    expect(() => publishSnapshots(generation("new"), { base, io })).toThrow(/INCOMPLETE_GENERATION/);

    expect(current("headless.json")).toBe("headless.json:old\n");
    expect(current("console.json")).toBe("console.json:old\n");
  });

  it("keeps the new generation and reports a failed backup cleanup", () => {
    publishSnapshots(generation("old"), { base });

    const result = publishSnapshots(generation("new"), {
      base,
      io: {
        rm: (path: string): void => {
          if (path.endsWith("snapshots.backup")) throw new Error("EBUSY");
          rmSync(path, { recursive: true, force: true });
        },
      },
    });

    expect(result.ok).toBe(true);
    expect(result.ok === true && result.warning).toMatch(/BACKUP_CLEANUP_FAILED: EBUSY/);
    expect(current("headless.json")).toBe("headless.json:new\n");
    expect(readdirSync(join(base, "snapshots.backup")).length).toBe(GENERATION_FILES.length);
  });
});

describe("publishSnapshots rename repair", () => {
  it("restores the old current when the second rename fails", () => {
    publishSnapshots(generation("old"), { base });

    const result = publishSnapshots(generation("new"), {
      base,
      io: ioFailing((from, to) => from === "snapshots.staging" && to === "snapshots"),
    });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toMatch(/^RENAME_FAILED: /);
    expect(current("headless.json")).toBe("headless.json:old\n");
    expect(existsSync(join(base, "snapshots.staging"))).toBe(false);
    expect(existsSync(join(base, "snapshots.backup"))).toBe(false);
  });

  it("promotes staging and succeeds with a warning when the restore also fails", () => {
    publishSnapshots(generation("old"), { base });
    let stagingAttempts = 0;

    const result = publishSnapshots(generation("new"), {
      base,
      io: ioFailing((from, to) => {
        if (from === "snapshots.backup" && to === "snapshots") return true;
        if (from === "snapshots.staging" && to === "snapshots") {
          stagingAttempts++;
          return stagingAttempts === 1;
        }
        return false;
      }),
    });

    expect(result.ok).toBe(true);
    expect(result.ok === true && result.warning).toMatch(/^RENAME_FAILED_THEN_PROMOTED: /);
    expect(current("headless.json")).toBe("headless.json:new\n");
  });

  it("reports CURRENT_ABSENT and lets recovery restore a complete generation", () => {
    publishSnapshots(generation("old"), { base });

    const result = publishSnapshots(generation("new"), {
      base,
      io: ioFailing(
        (from, to) => (from === "snapshots.staging" && to === "snapshots") || (from === "snapshots.backup" && to === "snapshots"),
      ),
    });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toMatch(/^CURRENT_ABSENT: /);
    expect(existsSync(join(base, "snapshots.backup"))).toBe(true);
    expect(existsSync(join(base, "snapshots.staging"))).toBe(true);

    recoverSnapshots({ base });

    expect(current("headless.json")).toBe("headless.json:old\n");
    expect(existsSync(join(base, "snapshots.backup"))).toBe(false);
    expect(existsSync(join(base, "snapshots.staging"))).toBe(false);
  });
});

describe("publishSnapshots restore versus cleanup", () => {
  it("reports RENAME_FAILED with the old current when only the staging cleanup fails", () => {
    publishSnapshots(generation("old"), { base });
    let stagingRemovals = 0;

    const result = publishSnapshots(generation("new"), {
      base,
      io: {
        rename: (from: string, to: string): void => {
          if (from.endsWith("/snapshots.staging") && to.endsWith("/snapshots")) throw new Error("EIO");
          renameSync(from, to);
        },
        rm: (path: string): void => {
          if (path.endsWith("snapshots.staging")) {
            stagingRemovals++;
            if (stagingRemovals > 1) throw new Error("EBUSY");
          }
          rmSync(path, { recursive: true, force: true });
        },
      },
    });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toMatch(/^RENAME_FAILED: /);
    expect(result.ok === false && result.warning).toMatch(/^STAGING_CLEANUP_FAILED: EBUSY/);
    expect(current("headless.json")).toBe("headless.json:old\n");
  });
});

describe("recoverSnapshots", () => {
  it("removes staging and keeps the current generation", () => {
    publishSnapshots(generation("old"), { base });
    mkdirSync(join(base, "snapshots.staging"));
    writeFileSync(join(base, "snapshots.staging", "half.json"), "half\n");

    recoverSnapshots({ base });

    expect(existsSync(join(base, "snapshots.staging"))).toBe(false);
    expect(current("headless.json")).toBe("headless.json:old\n");
  });

  it("restores a backup when the publication stopped between its renames", () => {
    publishSnapshots(generation("old"), { base });
    renameSync(join(base, "snapshots"), join(base, "snapshots.backup"));

    recoverSnapshots({ base });

    expect(current("headless.json")).toBe("headless.json:old\n");
    expect(existsSync(join(base, "snapshots.backup"))).toBe(false);
  });

  it("keeps the current generation and drops a leftover backup", () => {
    publishSnapshots(generation("new"), { base });
    cpSync(join(base, "snapshots"), join(base, "snapshots.backup"), { recursive: true });

    recoverSnapshots({ base });

    expect(current("headless.json")).toBe("headless.json:new\n");
    expect(existsSync(join(base, "snapshots.backup"))).toBe(false);
  });

  it("promotes a verified staging left by an interrupted first publication", () => {
    mkdirSync(join(base, "snapshots.staging"));
    for (const name of GENERATION_FILES) writeFileSync(join(base, "snapshots.staging", name), pinned(name));

    recoverSnapshots({ base });

    expect(readdirSync(join(base, "snapshots")).sort()).toEqual(fourNames);
    expect(existsSync(join(base, "snapshots.staging"))).toBe(false);
  });

  it("discards an unverified staging and creates no current", () => {
    mkdirSync(join(base, "snapshots.staging"));
    for (const name of ["headless.json", "sdk.json", "console.json"]) {
      writeFileSync(join(base, "snapshots.staging", name), pinned(name));
    }

    recoverSnapshots({ base });

    expect(existsSync(join(base, "snapshots"))).toBe(false);
    expect(existsSync(join(base, "snapshots.staging"))).toBe(false);
  });
});

describe("publishCandidate", () => {
  it("refuses while .publish-block exists, even beside a go: true report", () => {
    const dir = evidence(validReport);
    writeFileSync(join(dir, ".publish-block"), "in progress\n");

    const result = publishCandidate(dir, { base });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toBe("PUBLISH_REFUSED: VALIDATION_IN_PROGRESS");
    expect(existsSync(join(base, "snapshots"))).toBe(false);
    expect(readFileSync(join(dir, "phase0-report.json"), "utf8")).toContain('"go":true');
  });

  it("refuses a missing, unparsable, non-go or incomplete-candidate evidence directory", () => {
    const cases: readonly { report?: unknown; files?: readonly string[]; pin?: (name: string) => string; expected: RegExp }[] = [
      { report: undefined, expected: /^PUBLISH_REFUSED: REPORT_MISSING$/ },
      { report: { go: false, candidate: { complete: true } }, expected: /not go: true/ },
      { report: { go: true, candidate: { complete: false } }, expected: /complete candidate/ },
      { report: validReport, files: ["headless.json"], expected: /candidate holds headless\.json/ },
      { report: validReport, pin: (name) => pinned(name).replace(DSH_PIN.version, "0.0.0"), expected: /CANDIDATE_INVALID: SNAPSHOT_PIN_MISMATCH: .*carries pin 0\.0\.0/ },
    ];
    for (const item of cases) {
      rmSync(join(base, "evidence"), { recursive: true, force: true });
      let dir: string;
      if (item.report === undefined) {
        dir = join(base, "evidence");
        mkdirSync(dir, { recursive: true });
      } else {
        dir = evidence(item.report, item.files ?? GENERATION_FILES, item.pin ?? pinned);
      }

      const result = publishCandidate(dir, { base, validateCandidate: () => [] });

      expect(result.ok).toBe(false);
      expect(result.ok === false && result.reason).toMatch(item.expected);
      expect(existsSync(join(base, "snapshots"))).toBe(false);
    }
  });

  it("refuses an unparsable report", () => {
    const dir = join(base, "evidence");
    mkdirSync(dir);
    writeFileSync(join(dir, "phase0-report.json"), "{not json");
    mkdirSync(join(dir, "candidate"));

    const result = publishCandidate(dir, { base });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toMatch(/PUBLISH_REFUSED: unreadable validation report/);
  });

  it("publishes, consumes the pair, and refuses a replay", () => {
    const dir = evidence(validReport);

    const first = publishCandidate(dir, { base, validateCandidate: () => [] });

    expect(first).toEqual({ ok: true });
    expect(readdirSync(join(base, "snapshots")).sort()).toEqual(fourNames);
    expect(existsSync(join(dir, "phase0-report.json"))).toBe(false);
    expect(existsSync(join(dir, "phase0-report.json.published"))).toBe(true);
    expect(existsSync(join(dir, "candidate"))).toBe(false);
    expect(existsSync(join(dir, "candidate.published"))).toBe(true);

    const replay = publishCandidate(dir, { base, validateCandidate: () => [] });

    expect(replay.ok).toBe(false);
    expect(replay.ok === false && replay.reason).toBe("PUBLISH_REFUSED: REPORT_CONSUMED");
    expect(readdirSync(join(base, "snapshots")).sort()).toEqual(fourNames);
  });
});

describe("removeRoot", () => {
  it("retries and reports the attempts that were needed", () => {
    let attempts = 0;
    const result = removeRoot(base, {
      attempts: 3,
      rm: () => {
        attempts++;
        if (attempts <= 2) throw new Error("EBUSY");
      },
    });

    expect(result).toEqual({ ok: true, attempts: 3 });
  });

  it("reports failure when every attempt fails", () => {
    const result = removeRoot(base, {
      attempts: 3,
      rm: () => {
        throw new Error("EPERM");
      },
    });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.cause).toBe("EPERM");
    expect(result.attempts).toBe(3);
  });
});

describe("shared lock", () => {
  it("refuses a missing or relative evidence directory", () => {
    expect(acquireLock(undefined, "validate")).toEqual({ ok: false, reason: "VALIDATION_REFUSED: INPUT_INVALID" });
    expect(acquireLock("relative/dir", "publish")).toEqual({ ok: false, reason: "VALIDATION_REFUSED: INPUT_INVALID" });
  });

  it("allows exactly one holder per evidence directory, for both kinds", () => {
    const first = acquireLock(base, "validate");
    expect(first.ok).toBe(true);

    expect(acquireLock(base, "validate")).toEqual({ ok: false, reason: "VALIDATION_REFUSED: LOCK_HELD" });
    expect(acquireLock(base, "publish")).toEqual({ ok: false, reason: "PUBLISH_REFUSED: VALIDATION_LOCKED" });

    const recorded = JSON.parse(readFileSync(lockPath(base), "utf8"));
    expect(recorded.kind).toBe("validate");
    expect(recorded.pid).toBe(process.pid);
    expect(typeof recorded.owner).toBe("string");
    if (first.ok) expect(releaseLock(first.owner)).toEqual({ released: true });
  });

  it("refuses an existing lock without inspecting or replacing it", () => {
    writeFileSync(lockPath(base), "stale content from another run");

    expect(acquireLock(base, "validate")).toEqual({ ok: false, reason: "VALIDATION_REFUSED: LOCK_HELD" });
    expect(readFileSync(lockPath(base), "utf8")).toBe("stale content from another run");
    rmSync(lockPath(base), { force: true });
  });

  it("refuses when the exclusive creation fails for another reason", () => {
    const denied = () => {
      const error = new Error("EPERM");
      Object.assign(error, { code: "EPERM" });
      throw error;
    };

    expect(acquireLock(base, "publish", { open: denied })).toEqual({
      ok: false,
      reason: "PUBLISH_REFUSED: LOCK_UNVERIFIED: EPERM",
    });
  });

  it("keeps the created lock when its metadata write fails", () => {
    const removed: string[] = [];
    const result = acquireLock(base, "validate", {
      write: () => {
        throw new Error("ENOSPC: no space left on device");
      },
      rm: (path) => {
        removed.push(path);
      },
    });

    expect(result).toEqual({ ok: false, reason: expect.stringMatching(/^VALIDATION_REFUSED: LOCK_METADATA_FAILED: ENOSPC/) });
    expect(removed).toEqual([]);
    expect(existsSync(lockPath(base))).toBe(true);
    expect(acquireLock(base, "validate")).toEqual({ ok: false, reason: "VALIDATION_REFUSED: LOCK_HELD" });
    expect(acquireLock(base, "publish")).toEqual({ ok: false, reason: "PUBLISH_REFUSED: VALIDATION_LOCKED" });
  });

  it("releases only for its owner", () => {
    const lock = acquireLock(base, "validate");
    expect(lock.ok).toBe(true);
    if (!lock.ok) return;

    expect(releaseLock("not-the-owner")).toEqual({ released: false, reason: "NOT_OWNER" });
    expect(existsSync(lockPath(base))).toBe(true);
    expect(releaseLock(lock.owner)).toEqual({ released: true });
    expect(existsSync(lockPath(base))).toBe(false);
  });

  it("reports a failed removal instead of throwing", () => {
    const lock = acquireLock(base, "validate");
    expect(lock.ok).toBe(true);
    if (!lock.ok) return;

    expect(
      releaseLock(lock.owner, {
        rm: () => {
          throw new Error("EACCES: permission denied");
        },
      }),
    ).toEqual({ released: false, reason: "RELEASE_FAILED: EACCES: permission denied" });
    expect(existsSync(lockPath(base))).toBe(false);
    expect(existsSync(`${lockPath(base)}.releasing.${lock.owner}`)).toBe(true);
  });

  it("reports an externally removed lock as already gone", () => {
    const lock = acquireLock(base, "validate");
    expect(lock.ok).toBe(true);
    if (!lock.ok) return;
    rmSync(lockPath(base), { force: true });

    expect(releaseLock(lock.owner)).toEqual({ released: true, alreadyGone: true });
  });

  it("blocks publication while a validator holds the lock", () => {
    const dir = evidence(validReport);
    const lock = acquireLock(dir, "validate");
    expect(lock.ok).toBe(true);

    expect(publishCandidate(dir, { base })).toEqual({ ok: false, reason: "PUBLISH_REFUSED: VALIDATION_LOCKED" });
    expect(existsSync(join(base, "snapshots"))).toBe(false);
    if (lock.ok) releaseLock(lock.owner);
  });

  it("holds the lock through consume and publication", () => {
    const dir = evidence(validReport);
    let observed: string | undefined;

    const result = publishCandidate(dir, {
      base,
      validateCandidate: () => [],
      io: {
        rename: (from: string, to: string): void => {
          if (to.endsWith("candidate.publishing")) {
            const attempted = acquireLock(dir, "validate");
            observed = attempted.ok ? "acquired" : attempted.reason;
          }
          renameSync(from, to);
        },
      },
    });

    expect(result).toEqual({ ok: true });
    expect(observed).toBe("VALIDATION_REFUSED: LOCK_HELD");
    expect(existsSync(lockPath(dir))).toBe(false);
  });

  it("keeps a successful publish result and appends a lock warning when release fails", () => {
    const dir = evidence(validReport);

    const result = publishCandidate(dir, {
      base,
      validateCandidate: () => [],
      lock: {
        rm: () => {
          throw new Error("EACCES: permission denied");
        },
      },
    });

    expect(result).toEqual({ ok: true, lockWarning: "LOCK_RELEASE_FAILED: RELEASE_FAILED: EACCES: permission denied" });
    expect(formatPublishResult(result)).toEqual(["WARN: LOCK_RELEASE_FAILED: RELEASE_FAILED: EACCES: permission denied"]);
    expect(existsSync(lockPath(dir))).toBe(false);
    const tombstones = readdirSync(dirname(lockPath(dir))).filter((name) =>
      name.startsWith(`${basename(lockPath(dir))}.releasing.`),
    );
    expect(tombstones).toHaveLength(1);
    expect(tombstones[0]).toMatch(/\.releasing\.[0-9a-f]{32}$/);
  });

  it("keeps a refused publish reason and appends the lock warning last", () => {
    const dir = join(base, "evidence");
    mkdirSync(dir, { recursive: true });

    const result = publishCandidate(dir, {
      base,
      lock: {
        rm: () => {
          throw new Error("EACCES");
        },
      },
    });

    expect(result).toEqual({
      ok: false,
      reason: "PUBLISH_REFUSED: REPORT_MISSING",
      lockWarning: "LOCK_RELEASE_FAILED: RELEASE_FAILED: EACCES",
    });
    expect(formatPublishResult(result)).toEqual(["PUBLISH_REFUSED: REPORT_MISSING", "WARN: LOCK_RELEASE_FAILED: RELEASE_FAILED: EACCES"]);
  });

  it("releases its lock after a refused publication", () => {
    const dir = join(base, "evidence");
    mkdirSync(dir, { recursive: true });

    expect(publishCandidate(dir, { base }).ok).toBe(false);

    const after = acquireLock(dir, "validate");
    expect(after.ok).toBe(true);
    if (after.ok) releaseLock(after.owner);
  });
});

describe("publishCandidate consumption", () => {
  it("publishes nothing when the consume move fails and leaves the pair canonical", () => {
    const dir = evidence(validReport);
    const reportBefore = readFileSync(join(dir, "phase0-report.json"), "utf8");

    const result = publishCandidate(dir, {
      base,
      validateCandidate: () => [],
      io: {
        rename: (from: string, to: string): void => {
          if (to.endsWith("phase0-report.json.publishing")) throw new Error("EBUSY");
          renameSync(from, to);
        },
      },
    });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toMatch(/^CONSUME_FAILED: /);
    expect(existsSync(join(base, "snapshots"))).toBe(false);
    expect(readFileSync(join(dir, "phase0-report.json"), "utf8")).toBe(reportBefore);
    expect(existsSync(join(dir, "candidate"))).toBe(true);
  });

  it("restores the canonical pair when publication fails after consumption", () => {
    publishSnapshots(generation("old"), { base });
    const dir = evidence(validReport);
    const reportBefore = readFileSync(join(dir, "phase0-report.json"), "utf8");

    const result = publishCandidate(dir, {
      base,
      validateCandidate: () => [],
      io: ioFailing((from, to) => from === "snapshots.staging" && to === "snapshots"),
    });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toMatch(/^RENAME_FAILED: /);
    expect(readFileSync(join(dir, "phase0-report.json"), "utf8")).toBe(reportBefore);
    expect(existsSync(join(dir, "candidate"))).toBe(true);
    expect(current("headless.json")).toBe("headless.json:old\n");
  });

  it("reports a failed final rename as a warning and still refuses a replay", () => {
    const dir = evidence(validReport);

    const result = publishCandidate(dir, {
      base,
      validateCandidate: () => [],
      io: {
        rename: (from: string, to: string): void => {
          if (to.endsWith("phase0-report.json.published")) throw new Error("EIO");
          renameSync(from, to);
        },
      },
    });

    expect(result.ok).toBe(true);
    expect(result.ok === true && result.warning).toMatch(/CONSUME_RENAME_FAILED: EIO/);
    expect(existsSync(join(dir, "phase0-report.json"))).toBe(false);
    expect(existsSync(join(dir, "phase0-report.json.publishing"))).toBe(true);

    expect(publishCandidate(dir, { base, validateCandidate: () => [] })).toEqual({ ok: false, reason: "PUBLISH_REFUSED: REPORT_CONSUMED" });
  });
});

describe("formatPublishResult", () => {
  it("prints both the reason and the warning of a failed publish", () => {
    expect(formatPublishResult({ ok: false, reason: "RENAME_FAILED: EIO", warning: "STAGING_CLEANUP_FAILED: EBUSY" })).toEqual([
      "RENAME_FAILED: EIO",
      "WARN: STAGING_CLEANUP_FAILED: EBUSY",
    ]);
    expect(formatPublishResult({ ok: false, reason: "PUBLISH_REFUSED: REPORT_CONSUMED" })).toEqual(["PUBLISH_REFUSED: REPORT_CONSUMED"]);
    expect(formatPublishResult({ ok: true, warning: "CONSUME_RENAME_FAILED: EIO" })).toEqual(["WARN: CONSUME_RENAME_FAILED: EIO"]);
    expect(formatPublishResult({ ok: true })).toEqual([]);
  });

  it("prints the lock warning after the transaction diagnostics", () => {
    expect(
      formatPublishResult({
        ok: false,
        reason: "RENAME_FAILED: EIO",
        warning: "STAGING_CLEANUP_FAILED: EBUSY",
        lockWarning: "LOCK_RELEASE_FAILED: NOT_OWNER",
      }),
    ).toEqual(["RENAME_FAILED: EIO", "WARN: STAGING_CLEANUP_FAILED: EBUSY", "WARN: LOCK_RELEASE_FAILED: NOT_OWNER"]);
    expect(formatPublishResult({ ok: true, lockWarning: "LOCK_RELEASE_FAILED: NOT_OWNER" })).toEqual(["WARN: LOCK_RELEASE_FAILED: NOT_OWNER"]);
  });
});

const LOAD_HEADLESS = [
  "credentials",
  "authorization",
  "deepseek-account",
  "agent-preset-registry",
  "tool-bash",
  "tool-pwsh",
  "tool-fs",
  "tool-fs-search",
  "tool-subagent",
  "tool-subagent-control",
  "tool-subagent-fork",
  "tool-workflow",
];
const LOAD_CONSOLE = ["credentials", "authorization", "webserver", "deepseek-account", "factory-console-signin"];

interface LoadOptions {
  readonly pin?: string;
  readonly profiles?: Partial<Record<"headless" | "sdk" | "console", string>>;
  readonly configs?: Partial<Record<"headless" | "sdk" | "console", unknown>>;
  readonly closure?: unknown;
}

/** A complete, loadable generation under `base`; the lock and validation tests need real files to read. */
function loadable(options: LoadOptions = {}): string {
  const dir = join(base, "snapshots");
  mkdirSync(dir, { recursive: true });
  const pin = options.pin ?? DSH_PIN.version;
  const configs: Record<"headless" | "sdk" | "console", unknown> = {
    headless: LOAD_HEADLESS.map((id) => ({ id })),
    sdk: [...LOAD_HEADLESS.map((id) => ({ id })), { id: "sdk-app-startup" }],
    console: LOAD_CONSOLE.map((id) => ({ id })),
    ...options.configs,
  };
  for (const profile of ["headless", "sdk", "console"] as const) {
    const header = options.profiles?.[profile] ?? profile;
    writeFileSync(join(dir, `${profile}.json`), JSON.stringify({ $snapshot: { pin, profile: header }, config: configs[profile] }));
  }
  writeFileSync(
    join(dir, "sdk-closure.json"),
    JSON.stringify(options.closure ?? { pin, rows: [{ id: "sdk-app-startup", disposition: "required-enabled", source: "A-11" }] }),
  );
  return dir;
}

function loadFailure(): SnapshotGenerationError {
  try {
    loadGeneration({ base });
  } catch (error) {
    if (error instanceof SnapshotGenerationError) return error;
    throw error;
  }
  throw new Error("expected loadGeneration to throw");
}

describe("loadGeneration", () => {
  it("fails closed when a file is missing", () => {
    loadable();
    rmSync(join(base, "snapshots", "sdk.json"));

    expect(loadFailure()).toMatchObject({ code: "SNAPSHOTS_INCOMPLETE", message: "SNAPSHOTS_INCOMPLETE: sdk.json" });
  });

  it("ignores the staging and backup scratch directories", () => {
    loadable();
    mkdirSync(join(base, "snapshots.staging"));
    mkdirSync(join(base, "snapshots.backup"));
    writeFileSync(join(base, "snapshots.staging", "headless.json"), JSON.stringify({ $snapshot: { pin: "9.9.9" }, config: [] }));
    writeFileSync(join(base, "snapshots.backup", "headless.json"), JSON.stringify({ $snapshot: { pin: "9.9.9" }, config: [] }));

    expect(loadGeneration({ base }).snapshots.headless).toEqual(LOAD_HEADLESS.map((id) => ({ id })));
  });

  it("reports a drifted snapshot pin instead of comparing", () => {
    loadable({ pin: "0.2.2-rc.5" });

    expect(loadFailure()).toMatchObject({ code: "SNAPSHOT_PIN_MISMATCH", found: "0.2.2-rc.5" });
  });

  it("rejects an empty profile array", () => {
    loadable({ configs: { headless: [] } });

    expect(loadFailure()).toMatchObject({ code: "SNAPSHOTS_INVALID", message: "SNAPSHOTS_INVALID: headless.json carries no rows" });
  });

  it("rejects a row without an id", () => {
    loadable({ configs: { headless: [...LOAD_HEADLESS.map((id) => ({ id })), {}] } });

    expect(loadFailure()).toMatchObject({ code: "SNAPSHOTS_INVALID", message: "SNAPSHOTS_INVALID: headless.json carries a row without an id" });
  });

  it("rejects a duplicate row id", () => {
    loadable({ configs: { headless: [...LOAD_HEADLESS.map((id) => ({ id })), { id: "credentials" }] } });

    expect(loadFailure()).toMatchObject({ code: "SNAPSHOTS_INVALID", message: "SNAPSHOTS_INVALID: headless.json repeats row credentials" });
  });

  it("rejects a profile missing a required row", () => {
    loadable({ configs: { headless: LOAD_HEADLESS.filter((id) => id !== "tool-bash").map((id) => ({ id })) } });

    expect(loadFailure()).toMatchObject({ code: "SNAPSHOTS_INVALID", message: "SNAPSHOTS_INVALID: headless.json does not carry tool-bash" });
  });

  it("rejects a console profile outside the five rows", () => {
    loadable({ configs: { console: [...LOAD_CONSOLE.map((id) => ({ id })), { id: "timer" }] } });

    expect(loadFailure()).toMatchObject({
      code: "SNAPSHOTS_INVALID",
      message: "SNAPSHOTS_INVALID: console.json carries timer outside the console composition",
    });
  });

  it("rejects a snapshot whose profile header names another profile", () => {
    loadable({ profiles: { headless: "sdk" } });

    expect(loadFailure()).toMatchObject({ code: "SNAPSHOTS_INVALID", message: "SNAPSHOTS_INVALID: headless.json carries profile sdk, expected headless" });
  });

  it("rejects an empty closure table", () => {
    loadable({ closure: { pin: DSH_PIN.version, rows: [] } });

    expect(loadFailure()).toMatchObject({ code: "SNAPSHOTS_INVALID", message: "SNAPSHOTS_INVALID: sdk-closure.json carries no rows" });
  });

  it("rejects a duplicate closure id", () => {
    loadable({
      closure: {
        pin: DSH_PIN.version,
        rows: [
          { id: "sdk-app-startup", disposition: "required-enabled", source: "A-11" },
          { id: "sdk-app-startup", disposition: "closed", source: "A-11" },
        ],
      },
    });

    expect(loadFailure()).toMatchObject({ code: "SNAPSHOTS_INVALID", message: "SNAPSHOTS_INVALID: sdk-closure.json classifies sdk-app-startup twice" });
  });

  it("rejects a closure table that is not exactly the sdk-only row set", () => {
    loadable({ closure: { pin: DSH_PIN.version, rows: [{ id: "other", disposition: "closed", source: "A-11" }] } });

    expect(loadFailure()).toMatchObject({ code: "SNAPSHOTS_INVALID", message: expect.stringContaining("missing: sdk-app-startup; extra: other") });
  });
});

describe("snapshots lock", () => {
  it("keys one lock per absolute lexical snapshots slot across absent, real and symlinked states", () => {
    const root = lockDir();
    const dir = join(base, "snapshots");

    const absent = snapshotsLockPath(dir, root);
    mkdirSync(dir);
    const real = snapshotsLockPath(dir, root);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(base, "external"));
    symlinkSync(join(base, "external"), dir);
    const symlinked = snapshotsLockPath(dir, root);

    expect(new Set([absent, real, symlinked]).size).toBe(1);
    expect(snapshotsLockPath(join(base, "snapshots", "..", "snapshots"), root)).toBe(absent);
    mkdirSync(join(base, "other"));
    expect(snapshotsLockPath(join(base, "other", "snapshots"), root)).not.toBe(absent);
  });

  it("shares one slot across parent-directory aliases", () => {
    const root = lockDir();
    const real = join(base, "real");
    mkdirSync(real);
    const alias = join(base, "alias");
    symlinkSync(real, alias);

    const viaReal = snapshotsLockPath(join(real, "snapshots"), root);
    const viaAlias = snapshotsLockPath(join(alias, "snapshots"), root);
    expect(viaAlias).toBe(viaReal);

    const inner = withSnapshotsLock(
      join(alias, "snapshots"),
      "load",
      () => withSnapshotsLock(join(real, "snapshots"), "publish", () => "won", { lockRoot: root }),
      { lockRoot: root },
    );
    expect(inner).toMatchObject({ ok: true, value: { ok: false, reason: "SNAPSHOTS_LOCKED", path: viaReal } });
  });

  it("fails closed when the snapshots parent cannot be resolved", () => {
    const root = lockDir();
    const dir = join(base, "missing", "snapshots");

    expect(() => snapshotsLockPath(dir, root)).toThrow(/SNAPSHOTS_LOCK_PATH_UNRESOLVED/);
    expect(() => withSnapshotsLock(dir, "load", () => "won", { lockRoot: root })).toThrow(/SNAPSHOTS_LOCK_PATH_UNRESOLVED/);
    expect(readdirSync(root)).toEqual([]);
  });

  it("ignores TMPDIR when deriving the lock path", () => {
    const root = lockDir();
    const dir = join(base, "snapshots");
    const previous = process.env["TMPDIR"];

    let first: string;
    let second: string;
    try {
      process.env["TMPDIR"] = lockDir();
      first = snapshotsLockPath(dir, root);
      process.env["TMPDIR"] = lockDir();
      second = snapshotsLockPath(dir, root);
    } finally {
      if (previous === undefined) delete process.env["TMPDIR"];
      else process.env["TMPDIR"] = previous;
    }

    expect(first).toBe(second);
  });

  it("derives the same default lock path in processes with different TMPDIR", () => {
    const dir = join(base, "snapshots");
    const script = `import { snapshotsLockPath } from ${JSON.stringify(new URL("./snapshot.ts", import.meta.url).href)}; process.stdout.write(snapshotsLockPath(${JSON.stringify(dir)}));`;
    const previous = process.env["MSTAR_LOCK_DIR"];
    delete process.env["MSTAR_LOCK_DIR"];
    let expected: string;
    try {
      expected = snapshotsLockPath(dir);
    } finally {
      if (previous !== undefined) process.env["MSTAR_LOCK_DIR"] = previous;
    }
    const childEnv = (tmp: string): NodeJS.ProcessEnv => {
      const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: tmp };
      delete env["MSTAR_LOCK_DIR"];
      return env;
    };

    const first = execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: childEnv(lockDir()), encoding: "utf8" });
    const second = execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: childEnv(lockDir()), encoding: "utf8" });

    expect(first).toBe(expected);
    expect(second).toBe(expected);
  });

  it("derives the same default lock root in processes with different HOME", () => {
    const dir = join(base, "snapshots");
    const script = `import { lockRoot, snapshotsLockPath } from ${JSON.stringify(new URL("./snapshot.ts", import.meta.url).href)}; process.stdout.write(JSON.stringify({ root: lockRoot(), path: snapshotsLockPath(${JSON.stringify(dir)}) }));`;
    const previous = process.env["MSTAR_LOCK_DIR"];
    delete process.env["MSTAR_LOCK_DIR"];
    let expected: { root: string; path: string };
    try {
      expected = { root: lockRoot(), path: snapshotsLockPath(dir) };
    } finally {
      if (previous !== undefined) process.env["MSTAR_LOCK_DIR"] = previous;
    }
    const childEnv = (home: string): NodeJS.ProcessEnv => {
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
      delete env["MSTAR_LOCK_DIR"];
      return env;
    };
    const child = (home: string): { root: string; path: string } =>
      JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: childEnv(home), encoding: "utf8" })) as {
        root: string;
        path: string;
      };

    expect(child(lockDir())).toEqual(expected);
    expect(child(lockDir())).toEqual(expected);
  });

  it("fails closed when the user info cannot be resolved", async () => {
    const previous = process.env["MSTAR_LOCK_DIR"];
    delete process.env["MSTAR_LOCK_DIR"];
    vi.resetModules();
    vi.doMock("node:os", async (importOriginal) => ({
      ...(await importOriginal<typeof os>()),
      userInfo: () => {
        throw new Error("no user");
      },
    }));
    try {
      const fresh = await import("./snapshot.ts");
      expect(() => fresh.lockRoot()).toThrow(/SNAPSHOTS_LOCK_ROOT_UNRESOLVED/);
      expect(() => fresh.snapshotsLockPath(join(base, "snapshots"))).toThrow(/SNAPSHOTS_LOCK_ROOT_UNRESOLVED/);
    } finally {
      vi.doUnmock("node:os");
      vi.resetModules();
      if (previous !== undefined) process.env["MSTAR_LOCK_DIR"] = previous;
    }
  });

  it("fails closed when the user home is not absolute", async () => {
    const previous = process.env["MSTAR_LOCK_DIR"];
    delete process.env["MSTAR_LOCK_DIR"];
    const relativeUserInfo = (() => ({ homedir: "relative/home" })) as unknown as typeof os.userInfo;
    vi.resetModules();
    vi.doMock("node:os", async (importOriginal) => ({
      ...(await importOriginal<typeof os>()),
      userInfo: relativeUserInfo,
    }));
    try {
      const fresh = await import("./snapshot.ts");
      const dir = join(base, "snapshots");

      expect(() => fresh.lockRoot()).toThrow(/SNAPSHOTS_LOCK_ROOT_UNRESOLVED/);
      expect(() => fresh.snapshotsLockPath(dir)).toThrow(/SNAPSHOTS_LOCK_ROOT_UNRESOLVED/);
      expect(() => fresh.withSnapshotsLock(dir, "load", () => "won")).toThrow(/SNAPSHOTS_LOCK_ROOT_UNRESOLVED/);
      expect(existsSync(resolve("relative"))).toBe(false);
    } finally {
      vi.doUnmock("node:os");
      vi.resetModules();
      if (previous !== undefined) process.env["MSTAR_LOCK_DIR"] = previous;
    }
  });

  it("honors an absolute MSTAR_LOCK_DIR and refuses a relative one", () => {
    const root = lockDir();
    const dir = join(base, "snapshots");
    const previous = process.env["MSTAR_LOCK_DIR"];
    process.env["MSTAR_LOCK_DIR"] = root;
    try {
      expect(dirname(snapshotsLockPath(dir))).toBe(root);
      process.env["MSTAR_LOCK_DIR"] = "relative/locks";
      expect(() => snapshotsLockPath(dir)).toThrow(/absolute/);
      expect(() => withSnapshotsLock(dir, "load", () => "won")).toThrow(/absolute/);
    } finally {
      if (previous === undefined) delete process.env["MSTAR_LOCK_DIR"];
      else process.env["MSTAR_LOCK_DIR"] = previous;
    }
  });

  it("holds the lock across the four reads and releases it after them", () => {
    const dir = loadable();
    const root = lockDir();
    const events: string[] = [];

    const loaded = loadGeneration(
      { base },
      {
        lock: { lockRoot: root },
        readFile: (path) => {
          events.push(path.replace(/^.*\//, ""));
          events.push(withSnapshotsLock(dir, "publish", () => "won", { lockRoot: root }).ok ? "second-acquired" : "second-refused");
          return readFileSync(path, "utf8");
        },
      },
    );

    expect(events.filter((event) => event.endsWith(".json"))).toEqual([...GENERATION_FILES]);
    expect(events.filter((event) => event === "second-refused")).toHaveLength(GENERATION_FILES.length);
    expect(loaded.snapshots.headless).toHaveLength(LOAD_HEADLESS.length);
    expect(withSnapshotsLock(dir, "publish", () => "won", { lockRoot: root })).toMatchObject({ ok: true });
  });

  it("refuses publish, recover and load while the lock is held, touching nothing", () => {
    const dir = loadable();
    const root = lockDir();
    const path = snapshotsLockPath(dir, root);

    const outcome = withSnapshotsLock(
      dir,
      "load",
      () => {
        expect(publishSnapshots(generation("x"), { base, snapshotsLock: { lockRoot: root } })).toEqual({ ok: false, reason: `SNAPSHOTS_LOCKED: ${path}` });
        expect(recoverSnapshots({ base }, { lockRoot: root })).toEqual({ ok: false, reason: `SNAPSHOTS_LOCKED: ${path}` });
        expect(() => loadGeneration({ base }, { lock: { lockRoot: root } })).toThrow(`SNAPSHOTS_LOCKED: ${path}`);
        return readdirSync(dir).sort();
      },
      { lockRoot: root },
    );

    expect(outcome).toMatchObject({ ok: true, value: fourNames });
    expect(existsSync(join(base, "snapshots.staging"))).toBe(false);
    expect(existsSync(join(base, "snapshots.backup"))).toBe(false);
  });

  it("acquires the snapshots lock exactly once when publish recovers first", () => {
    const root = lockDir();
    let opens = 0;

    const result = publishSnapshots(generation("a"), {
      base,
      snapshotsLock: {
        lockRoot: root,
        open: (path) => {
          opens++;
          return openSync(path, "wx");
        },
      },
    });

    expect(result).toEqual({ ok: true });
    expect(opens).toBe(1);
  });

  it("never replaces or removes a lock whose recorded pid is dead", () => {
    const dir = join(base, "snapshots");
    const root = lockDir();
    const path = snapshotsLockPath(dir, root);
    writeFileSync(path, `${JSON.stringify({ purpose: "publish", pid: 999_999, owner: "dead" })}\n`, { flag: "wx" });
    const before = readFileSync(path, "utf8");

    expect(publishSnapshots(generation("a"), { base, snapshotsLock: { lockRoot: root } })).toEqual({ ok: false, reason: `SNAPSHOTS_LOCKED: ${path}` });
    expect(recoverSnapshots({ base }, { lockRoot: root })).toEqual({ ok: false, reason: `SNAPSHOTS_LOCKED: ${path}` });
    expect(() => loadGeneration({ base }, { lock: { lockRoot: root } })).toThrow(`SNAPSHOTS_LOCKED: ${path}`);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(existsSync(join(base, "snapshots"))).toBe(false);
  });

  it("releases only its own lock", () => {
    const dir = join(base, "snapshots");
    const root = lockDir();
    const path = snapshotsLockPath(dir, root);

    const outcome = withSnapshotsLock(
      dir,
      "load",
      () => {
        writeFileSync(path, JSON.stringify({ purpose: "publish", pid: process.pid, owner: "someone-else" }));
        return "value";
      },
      { lockRoot: root },
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error("expected the lock");
    expect(outcome.release).toMatchObject({ released: false, reason: expect.stringContaining("NOT_OWNER") });
    expect(existsSync(path)).toBe(true);
  });

  it("fails closed when the load lock cannot be released", () => {
    loadable();
    const root = lockDir();

    expect(() =>
      loadGeneration({ base }, { lock: { lockRoot: root, readLock: () => JSON.stringify({ purpose: "load", pid: process.pid, owner: "other" }) } }),
    ).toThrow(/SNAPSHOTS_LOCK_RELEASE_FAILED/);
  });

  it("does not overwrite a snapshots lock acquired during release", () => {
    const dir = join(base, "snapshots");
    mkdirSync(dir);
    const root = lockDir();
    const path = snapshotsLockPath(dir, root);
    const holder = JSON.stringify({ purpose: "publish", pid: process.pid, owner: "new-holder" });

    const outcome = withSnapshotsLock(dir, "load", () => "value", {
      lockRoot: root,
      readLock: (file) => {
        if (file.includes(".releasing.")) {
          // The canonical path is free after the rename; a new holder acquires it before the restore.
          writeFileSync(path, holder, { flag: "wx" });
          return JSON.stringify({ purpose: "load", pid: process.pid, owner: "foreign" });
        }
        return readFileSync(file, "utf8");
      },
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.release).toMatchObject({ released: false, reason: expect.stringContaining("NOT_OWNER") });
    expect(readFileSync(path, "utf8")).toBe(holder);
  });

  it("leaves a foreign lock intact and removes only its own lock root", () => {
    const dir = join(base, "snapshots");
    const root = lockDir();
    const path = snapshotsLockPath(dir, root);
    writeFileSync(path, `${JSON.stringify({ purpose: "publish", pid: process.pid, owner: "foreign" })}\n`, { flag: "wx" });

    expect(publishSnapshots(generation("a"), { base, snapshotsLock: { lockRoot: root } })).toEqual({ ok: false, reason: `SNAPSHOTS_LOCKED: ${path}` });
    expect(readFileSync(path, "utf8")).toContain("foreign");

    // The isolated root is removed only after the foreign lock was asserted intact.
    rmSync(root, { recursive: true, force: true });
    expect(existsSync(path)).toBe(false);
  });
});

describe("evidence lock identity", () => {
  it("keys one slot across parent aliases, a trailing slash and before creation, and refuses a final symlink", () => {
    const root = lockDir();
    const dir = join(base, "evidence");
    const before = evidenceLockPath(dir, root);

    expect(evidenceLockPath(dir, root)).toBe(before);
    mkdirSync(dir);
    expect(evidenceLockPath(dir, root)).toBe(before);
    expect(evidenceLockPath(`${dir}/`, root)).toBe(before);

    const aliasParent = join(base, "alias-parent");
    symlinkSync(base, aliasParent);
    expect(evidenceLockPath(join(aliasParent, "evidence"), root)).toBe(before);

    const link = join(base, "link");
    symlinkSync(dir, link);
    expect(() => evidenceLockPath(link, root)).toThrow(/EVIDENCE_LOCK_PATH_UNRESOLVED/);

    mkdirSync(join(base, "other"));
    expect(evidenceLockPath(join(base, "other"), root)).not.toBe(before);
  });

  it("resolves through the nearest existing ancestor and keeps the key after creation", () => {
    const root = lockDir();
    const deep = join(base, "a", "b", "c");

    const before = evidenceLockPath(deep, root);
    mkdirSync(deep, { recursive: true });

    expect(evidenceLockPath(deep, root)).toBe(before);
  });

  it("prints one path in processes with different TMPDIR and HOME", () => {
    const dir = join(base, "evidence");
    mkdirSync(dir);
    const script = `import { evidenceLockPath } from ${JSON.stringify(new URL("./snapshot.ts", import.meta.url).href)}; process.stdout.write(evidenceLockPath(${JSON.stringify(dir)}));`;
    const env = (tmp: string, home: string): NodeJS.ProcessEnv => ({
      ...process.env,
      MSTAR_LOCK_DIR: lockRootDir,
      TMPDIR: tmp,
      HOME: home,
    });

    const first = execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: env(lockDir(), lockDir()), encoding: "utf8" });
    const second = execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: env(lockDir(), lockDir()), encoding: "utf8" });

    expect(first).toBe(second);
    expect(first.startsWith(lockRootDir)).toBe(true);
  });

  it("refuses an unresolvable lock root with no directory created", async () => {
    const previous = process.env["MSTAR_LOCK_DIR"];
    delete process.env["MSTAR_LOCK_DIR"];
    vi.resetModules();
    vi.doMock("node:os", async (importOriginal) => ({
      ...(await importOriginal<typeof os>()),
      userInfo: () => {
        throw new Error("no user");
      },
    }));
    try {
      const fresh = await import("./snapshot.ts");
      const dir = join(base, "evidence");

      expect(fresh.acquireLock(dir, "validate")).toEqual({
        ok: false,
        reason: expect.stringMatching(/^VALIDATION_REFUSED: LOCK_ROOT_UNRESOLVED: /),
      });
      expect(existsSync(dir)).toBe(false);
    } finally {
      vi.doUnmock("node:os");
      vi.resetModules();
      if (previous !== undefined) process.env["MSTAR_LOCK_DIR"] = previous;
    }
  });
});

describe("rename-to-releasing", () => {
  it("leaves no .releasing file after a successful release", () => {
    const lock = acquireLock(base, "validate");
    expect(lock.ok).toBe(true);
    if (!lock.ok) return;

    expect(releaseLock(lock.owner)).toEqual({ released: true });
    expect(existsSync(lockPath(base))).toBe(false);
    expect(existsSync(`${lockPath(base)}.releasing`)).toBe(false);
  });

  it("moves a foreign owner back to the lock path and reports NOT_OWNER", () => {
    const lock = acquireLock(base, "validate");
    expect(lock.ok).toBe(true);
    if (!lock.ok) return;
    let reads = 0;
    const path = lockPath(base);
    const actual = readFileSync(path, "utf8");

    const result = releaseLock(lock.owner, {
      readLock: () => {
        reads++;
        return reads === 1 ? actual : JSON.stringify({ kind: "validate", pid: process.pid, owner: "foreign" });
      },
    });

    expect(result).toEqual({ released: false, reason: "NOT_OWNER" });
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(actual);
    expect(existsSync(`${path}.releasing.${lock.owner}`)).toBe(false);
  });

  it("does not overwrite a lock acquired during release", () => {
    const lock = acquireLock(base, "validate");
    expect(lock.ok).toBe(true);
    if (!lock.ok) return;
    const path = lockPath(base);
    let second: ReturnType<typeof acquireLock> | undefined;

    const result = releaseLock(lock.owner, {
      readLock: (file) => {
        if (file.includes(`.releasing.${lock.owner}`)) {
          // Between the rename and the owner re-read, another holder takes the canonical path.
          second = acquireLock(base, "publish");
          return JSON.stringify({ kind: "validate", pid: process.pid, owner: "foreign" });
        }
        return readFileSync(file, "utf8");
      },
    });

    expect(result).toEqual({ released: false, reason: "NOT_OWNER" });
    expect(second?.ok).toBe(true);
    if (second?.ok) {
      expect(readFileSync(path, "utf8")).toContain(second.owner);
      expect(releaseLock(second.owner)).toEqual({ released: true });
    }
    expect(existsSync(`${path}.releasing.${lock.owner}`)).toBe(true);
  });

  it("never lets a pre-existing foreign .releasing file block acquisition", () => {
    writeFileSync(`${lockPath(base)}.releasing.deadbeef`, "foreign");

    const lock = acquireLock(base, "validate");

    expect(lock.ok).toBe(true);
    if (lock.ok) expect(releaseLock(lock.owner)).toEqual({ released: true });
  });
});

describe("evidence root resolution", () => {
  it("refuses a final symlink even with a trailing separator", () => {
    const target = join(base, "target");
    const link = join(base, "link");
    mkdirSync(target);
    symlinkSync(target, link);
    const refusal = { ok: false, cause: expect.stringContaining("symbolic link") };

    expect(checkEvidenceDir(link)).toEqual(refusal);
    expect(checkEvidenceDir(`${link}/`)).toEqual(refusal);
  });

  it("detects parent components with every platform separator", () => {
    expect(hasParentSegment("C:/a/../b", "win32")).toBe(true);
    expect(hasParentSegment("C:\\a\\..\\b", "win32")).toBe(true);
    expect(hasParentSegment("/a/../b", "linux")).toBe(true);
    expect(hasParentSegment("/a/b..c", "linux")).toBe(false);
    expect(hasParentSegment("C:\\a\\b..c", "win32")).toBe(false);
  });

  it("refuses an ambiguous parent spelling", () => {
    const dir = join(base, "evidence");
    mkdirSync(dir);

    expect(checkEvidenceDir(`${base}/evidence/../evidence`)).toEqual({
      ok: false,
      cause: expect.stringContaining("ambiguous spelling"),
    });
  });

  it("refuses an existing dangling entry instead of treating it as absent", () => {
    const dangling = join(base, "dangling");
    symlinkSync(join(base, "missing-target"), dangling);

    expect(() => evidenceLockPath(dangling, lockDir())).toThrow(/EVIDENCE_LOCK_PATH_UNRESOLVED/);
    expect(checkEvidenceDir(dangling)).toEqual({ ok: false, cause: expect.stringContaining("symbolic link") });
  });

  it("treats the filesystem root as an ancestor of every path beneath it", () => {
    const root = parse(base).root;

    expect(containedDestinations(root, base, join(base, "home", "profiles"))).toEqual({ ok: true });
  });

  it("refuses a console destination that exists but cannot resolve", () => {
    const home = join(base, "home");
    const profiles = join(home, "profiles");
    mkdirSync(home);
    symlinkSync(join(base, "missing-target"), profiles);

    const check = containedDestinations(home, profiles);

    expect(check.ok).toBe(false);
    expect(check.ok === false && check.canonical).toContain("UNRESOLVED");
  });

  it("resolves a parent alias to one canonical evidence path", () => {
    const real = join(base, "real");
    const alias = join(base, "alias");
    mkdirSync(real);
    symlinkSync(real, alias);

    expect(resolveEvidenceDir(join(alias, "evidence"))).toEqual({
      ok: true,
      path: join(realpathSync(real), "evidence"),
    });
  });
});

describe("evidence ownership", () => {
  it("removes exactly the owned names and preserves unrelated entries", () => {
    const dir = join(base, "evidence");
    mkdirSync(dir);
    writeFileSync(join(dir, "operator-notes.txt"), "notes");
    mkdirSync(join(dir, "screenshots"));
    writeFileSync(join(dir, "screenshots", "one.png"), "png");
    writeFileSync(join(dir, "phase0-report.json"), "{}");
    writeFileSync(join(dir, "version.txt"), "v");
    mkdirSync(join(dir, "candidate"));
    writeFileSync(join(dir, "control-x.json"), "[]");

    clearEvidence(dir);

    expect(readFileSync(join(dir, "operator-notes.txt"), "utf8")).toBe("notes");
    expect(readFileSync(join(dir, "screenshots", "one.png"), "utf8")).toBe("png");
    for (const name of ["phase0-report.json", "version.txt", "candidate", "control-x.json"]) {
      expect(existsSync(join(dir, name))).toBe(false);
    }
  });

  it("refuses an owned name of the wrong type without touching a byte", () => {
    const dir = join(base, "evidence");
    mkdirSync(dir);
    writeFileSync(join(dir, "phase0-report.json"), '{"go":true}');
    writeFileSync(join(dir, "candidate"), "not a directory");

    expect(checkEvidenceDir(dir)).toEqual({ ok: false, cause: "candidate" });
    expect(readFileSync(join(dir, "phase0-report.json"), "utf8")).toBe('{"go":true}');
    expect(readdirSync(dir).sort()).toEqual(["candidate", "phase0-report.json"]);
  });

  it("refuses a regular file at the evidence path", () => {
    const file = join(base, "evidence-file");
    writeFileSync(file, "keep");

    expect(checkEvidenceDir(file).ok).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("keep");
  });

  it("accepts an absent path and a compatible directory", () => {
    expect(checkEvidenceDir(join(base, "absent"))).toEqual({ ok: true });
    const dir = join(base, "evidence");
    mkdirSync(dir);
    writeFileSync(join(dir, "phase0-report.json"), "{}");
    mkdirSync(join(dir, "candidate"));

    expect(checkEvidenceDir(dir)).toEqual({ ok: true });
  });
});

describe("publishCandidate candidate validation", () => {
  it("refuses a symlinked evidence root", () => {
    const target = join(base, "target");
    const link = join(base, "link");
    mkdirSync(target);
    symlinkSync(target, link);

    expect(publishCandidate(link, { base, validateCandidate: () => [] })).toEqual({
      ok: false,
      reason: expect.stringMatching(/^PUBLISH_REFUSED: EVIDENCE_DIR_INCOMPATIBLE: /),
    });
  });

  it("refuses without a validator and touches nothing", () => {
    const dir = evidence(validReport);

    const result = publishCandidate(dir, { base });

    expect(result).toEqual({ ok: false, reason: "PUBLISH_REFUSED: CANDIDATE_VALIDATOR_MISSING" });
    expect(existsSync(join(base, "snapshots"))).toBe(false);
    expect(existsSync(join(dir, "candidate"))).toBe(true);
    expect(existsSync(join(dir, "phase0-report.json"))).toBe(true);
  });

  it("refuses a baseline the guard would reject and leaves the pair intact", () => {
    const consoleWithPort = `${JSON.stringify(
      {
        $snapshot: { pin: DSH_PIN.version, profile: "console" },
        config: CANDIDATE_ROWS.console.map((id) => (id === "webserver" ? { id, config: { host: "127.0.0.1", port: 4173 } } : { id })),
      },
      null,
      2,
    )}\n`;
    const dir = evidence(validReport, GENERATION_FILES, (name) => (name === "console.json" ? consoleWithPort : pinned(name)));

    const result = publishCandidate(dir, {
      base,
      validateCandidate: (generation) =>
        baselineViolations(generation, ["console"]).map((violation) =>
          violation.kind === "boundary" ? `${violation.profile}:${violation.rule}:${violation.row ?? "-"}:${violation.message}` : "unexpected",
        ),
    });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toMatch(
      /^PUBLISH_REFUSED: CANDIDATE_BASELINE_INVALID: console:console-loopback-host:webserver:/,
    );
    expect(existsSync(join(dir, "candidate"))).toBe(true);
    expect(existsSync(join(base, "snapshots"))).toBe(false);
  });

  it("refuses a malformed candidate as CANDIDATE_INVALID", () => {
    const dir = evidence(validReport, GENERATION_FILES, (name) => (name === "sdk-closure.json" ? "{not json" : pinned(name)));

    const result = publishCandidate(dir, { base, validateCandidate: () => [] });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toMatch(/^PUBLISH_REFUSED: CANDIDATE_INVALID: SNAPSHOTS_INVALID: /);
  });

  it("reads each candidate name exactly once", () => {
    const dir = evidence(validReport);
    const reads: string[] = [];

    const result = publishCandidate(dir, {
      base,
      validateCandidate: () => [],
      io: {
        readFile: (path) => {
          reads.push(path.replace(/^.*\//, ""));
          return readFileSync(path, "utf8");
        },
      },
    });

    expect(result).toEqual({ ok: true });
    expect(reads.sort()).toEqual(fourNames);
  });
});

describe("openHome", () => {
  it.skipIf(isRoot)("keeps an ordinary descriptor-open failure's cause", () => {
    const dir = mkdtempSync(join(os.tmpdir(), "dsh-open-"));
    try {
      const approved = homeIdentity(dir);
      chmodSync(dir, 0o000);

      let thrown: unknown;
      try {
        openHome(approved);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(HomeOpenError);
      expect(thrown).toBeInstanceOf(TargetInvalidError);
      expect((thrown as HomeOpenError).cause).toMatchObject({ code: "EACCES" });
      expect((thrown as Error).message).toContain("HOME_UNWRITABLE");
    } finally {
      chmodSync(dir, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the cause when the approved binding is unchanged", () => {
    const dir = mkdtempSync(join(os.tmpdir(), "dsh-open-"));
    try {
      const approved = homeIdentity(dir);
      let thrown: unknown;
      try {
        openHome(approved, {
          open: () => {
            throw Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" });
          },
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(HomeOpenError);
      expect((thrown as HomeOpenError).cause).toMatchObject({ code: "EMFILE" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports a binding that disappears during acquisition as changed", () => {
    const dir = mkdtempSync(join(os.tmpdir(), "dsh-open-"));
    const moved = join(dirname(dir), `${basename(dir)}-moved`);
    try {
      const approved = homeIdentity(dir);
      let thrown: unknown;
      try {
        openHome(approved, {
          open: () => {
            renameSync(dir, moved);
            throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
          },
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(TargetInvalidError);
      expect(thrown).not.toBeInstanceOf(HomeOpenError);
      expect((thrown as Error).message).toContain("HOME_CHANGED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(moved, { recursive: true, force: true });
    }
  });
  it("keeps an I/O close failure retryable", () => {
    const dir = mkdtempSync(join(os.tmpdir(), "dsh-open-"));
    try {
      let attempts = 0;
      const handle = openHome(homeIdentity(dir), {
        close: (fd) => {
          attempts += 1;
          if (attempts === 1) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
          closeSync(fd);
        },
      });

      expect(() => handle.close()).toThrow(/EIO/);
      handle.close();
      handle.close();
      expect(attempts).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats a descriptor the OS already closed as closed", () => {
    const dir = mkdtempSync(join(os.tmpdir(), "dsh-open-"));
    try {
      const handle = openHome(homeIdentity(dir));
      closeSync(handle.fd);

      expect(() => handle.close()).not.toThrow();
      expect(() => handle.close()).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("materializeConsoleProfile", () => {
  /** Approves, pins and closes the home around one materialization, as the guard does. */
  const materialize = async (home: string): Promise<void> => {
    const handle = openHome(homeIdentity(home));
    try {
      await materializeConsoleProfile(handle, process.execPath);
    } finally {
      handle.close();
    }
  };

  /** The copy child publishes its pid at the hook point; only a real clock crosses that boundary. */
  const waitForFile = async (path: string): Promise<void> => {
    const deadline = Date.now() + 10_000;
    while (!existsSync(path)) {
      if (Date.now() >= deadline) throw new Error(`timed out waiting for ${path}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  /** One immediate probe: a joined child is reaped before the call, so no retry may hide a delay. */
  const pidAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw error;
    }
  };

  /**
   * The hook record is a short line this run published. It is read at the probe boundary with the
   * same bounds as every other marker: one regular no-follow file, a bounded byte count, and a
   * canonical decimal that is not this runner's own pid or a reserved selector. Never a bare
   * whole-file-to-number conversion.
   */
  const hookPid = (path: string): number => {
    let fd: number | undefined;
    try {
      fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      if (!fstatSync(fd).isFile()) throw new Error(`${path} is not a regular hook record`);
      const buffer = Buffer.alloc(33);
      const read = readSync(fd, buffer, 0, buffer.length, 0);
      const text = read > 0 && read <= 32 ? buffer.subarray(0, read).toString("utf8") : "";
      if (!/^[1-9]\d*$/.test(text)) throw new Error(`${path} carries no bounded hook pid`);
      const pid = Number(text);
      // PID 1 is the reserved group selector, not a member this run can have spawned.
      if (pid <= 1 || pid > 2_147_483_647 || pid === process.pid) throw new Error(`${path} carries no hook signal target`);
      return pid;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  };

  /** A settlement observed from launch: the value or the rejection, never an unhandled rejection. */
  type Observed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown };

  /** The child materializer as the guard launches it, with an explicit token and pin for edge cases. */
  const runChild = (
    home: string,
    owner: string,
    pin: string = DSH_PIN.version,
  ): { readonly status: number | null; readonly stderr: string } => {
    const identity = homeIdentity(home);
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("./materialize-console.mjs", import.meta.url)),
        fileURLToPath(new URL("./profiles", import.meta.url)),
        pin,
        String(identity.dev),
        String(identity.ino),
        identity.path,
      ],
      { cwd: identity.path, env: { ...process.env, MSTAR_MATERIALIZE_OWNER: owner }, encoding: "utf8" },
    );
    return { status: result.status, stderr: result.stderr };
  };

  it("refuses a same-inode root relocated to another canonical path", async () => {
    const home = join(base, "home");
    const moved = join(base, "moved-home");
    mkdirSync(home);
    const handle = openHome(homeIdentity(home));
    try {
      renameSync(home, moved);
      symlinkSync(moved, home);
      await expect(materializeConsoleProfile(handle, process.execPath)).rejects.toThrow(/HOME_CHANGED/);
    } finally {
      handle.close();
    }

    expect(existsSync(join(moved, "profiles"))).toBe(false);
  });

  it("refuses to pin a home whose approved path no longer names it", () => {
    const home = join(base, "home");
    const moved = join(base, "moved-home");
    mkdirSync(home);
    const approved = homeIdentity(home);
    renameSync(home, moved);
    symlinkSync(moved, home);

    expect(() => openHome(approved)).toThrow(/HOME_CHANGED/);
  });

  it("refuses a root replaced after the handle was opened", async () => {
    const home = join(base, "home");
    const outside = join(base, "outside");
    mkdirSync(home);
    mkdirSync(outside);
    const handle = openHome(homeIdentity(home));
    try {
      rmSync(home, { recursive: true, force: true });
      symlinkSync(outside, home);
      await expect(materializeConsoleProfile(handle, process.execPath)).rejects.toThrow(/HOME_CHANGED/);
    } finally {
      handle.close();
    }

    expect(existsSync(join(outside, "profiles"))).toBe(false);
  });

  it("refuses a home replaced by a new directory after the handle was opened", async () => {
    const home = join(base, "home");
    mkdirSync(home);
    const handle = openHome(homeIdentity(home));
    try {
      rmSync(home, { recursive: true, force: true });
      mkdirSync(home);
      await expect(materializeConsoleProfile(handle, process.execPath)).rejects.toThrow(/HOME_CHANGED/);
    } finally {
      handle.close();
    }

    expect(existsSync(join(home, "profiles"))).toBe(false);
  });

  it("refuses a missing interpreter without falling back to the ambient process", async () => {
    const home = join(base, "home");
    mkdirSync(home);
    const handle = openHome(homeIdentity(home));
    try {
      await expect(materializeConsoleProfile(handle, join(base, "missing-node"))).rejects.toThrow(/MATERIALIZE_FAILED/);
    } finally {
      handle.close();
    }
    expect(existsSync(join(home, "profiles"))).toBe(false);
  });

  it("refuses a concurrent materialization with HOME_BUSY and leaves the foreign lock", async () => {
    const home = join(base, "home");
    mkdirSync(home);
    writeFileSync(join(home, ".guard-materialize.lock"), "other-run");

    await expect(materialize(home)).rejects.toThrow(/HOME_BUSY/);

    expect(readFileSync(join(home, ".guard-materialize.lock"), "utf8")).toBe("other-run");
    expect(existsSync(join(home, "profiles"))).toBe(false);
  });

  it("retains a foreign final lock and vetoes the enclosing disposal", async () => {
    const home = join(base, "home");
    mkdirSync(home);
    const handle = openHome(homeIdentity(home));
    // The approved name is canonical: the retention evidence is reported under that spelling.
    const lock = join(handle.identity.path, ".guard-materialize.lock");
    writeFileSync(lock, "other-run");
    let failure: TargetInvalidError | undefined;
    try {
      failure = await materializeConsoleProfile(handle, process.execPath).then(
        () => undefined,
        (cause: unknown) => cause as TargetInvalidError,
      );
    } finally {
      handle.close();
    }

    expect(failure).toBeInstanceOf(TargetInvalidError);
    // The child's refusal stays primary and never echoes the foreign owner token.
    expect(failure?.message).toMatch(/^TARGET_INVALID: HOME_BUSY: /);
    expect(failure?.message).not.toContain("other-run");
    // An unmatched regular lock is foreign evidence, exactly like a mismatched staging record.
    expect(failure?.cleanup).toContain(`${lock}: not this run's acquisition; retained`);
    expect(failure?.retainHome).toBe(true);
    expect(readFileSync(lock, "utf8")).toBe("other-run");

    // Every enclosing owner honours the veto: the home and the lock it protects stay on disk.
    const release = releaseRoot(base, failure);
    expect(release).toMatchObject({ ok: true, retained: true });
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(lock, "utf8")).toBe("other-run");
  });

  it("keeps a primary refusal and its retention when both inner closes fail", async () => {
    const home = join(base, "home");
    mkdirSync(home);
    const lock = join(home, ".guard-materialize.lock");
    writeFileSync(lock, "other-run");
    const handle = openHome(homeIdentity(home));
    // The approved name is canonical: cleanup reports the retained entry under that spelling.
    const lockEntryPath = join(handle.identity.path, ".guard-materialize.lock");
    let failure: TargetInvalidError | undefined;
    try {
      failure = await materializeConsoleProfile(handle, process.execPath, undefined, {
        // The child's bound-directory close refuses, and so does the parent's owner-record close.
        env: { NODE_ENV: "test", MSTAR_MATERIALIZE_SEAM: "close-cwd" },
        // The real descriptor is released, then the modeled refusal is reported: a failed production
        // close is never retried, so the fixture must not keep the fd it seized.
        closeRecord: (fd) => {
          closeSync(fd);
          throw Object.assign(new Error("EIO: the owner-record close was refused"), { code: "EIO" });
        },
      }).then(
        () => undefined,
        (cause: unknown) => cause as TargetInvalidError,
      );
    } finally {
      handle.close();
    }

    expect(failure).toBeInstanceOf(TargetInvalidError);
    // Both closes are diagnostics beside the refusal, never a replacement for it.
    expect(failure?.message).toMatch(/^TARGET_INVALID: HOME_BUSY: /);
    expect(failure?.cleanup?.some((entry) => entry.startsWith("close ."))).toBe(true);
    // The readable foreign record keeps its ownership mismatch, and the failed close composes onto
    // that same reason instead of replacing it.
    expect(failure?.cleanup).toContain(
      `${lockEntryPath}: not this run's acquisition; close failed: EIO: the owner-record close was refused; retained`,
    );
    expect(failure?.cleanup?.join("; ")).not.toContain("other-run");
    // A close that cannot prove ownership leaves the lock retained and the veto standing.
    expect(failure?.retainHome).toBe(true);
    expect(readFileSync(lock, "utf8")).toBe("other-run");
    expect(releaseRoot(base, failure).retained).toBe(true);
    expect(existsSync(lock)).toBe(true);
  });

  it("refuses a symlinked lock without following or removing it", async () => {
    const home = join(base, "home");
    const outside = join(base, "outside.lock");
    mkdirSync(home);
    writeFileSync(outside, "foreign-owner");
    symlinkSync(outside, join(home, ".guard-materialize.lock"));

    await expect(materialize(home)).rejects.toThrow(/HOME_BUSY/);

    // Exclusive link creation refuses the entry without following it, and nothing of ours is written.
    expect(readFileSync(outside, "utf8")).toBe("foreign-owner");
    expect(lstatSync(join(home, ".guard-materialize.lock")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(home, "profiles"))).toBe(false);
  });

  it("refuses conflicting destination content without deleting it", async () => {
    const home = join(base, "home");
    const profile = join(home, "profiles", "factory-console");
    const extra = join(profile, "unrelated.txt");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "package.json"), "not the fixture\n");
    writeFileSync(extra, "keep me\n");

    await expect(materialize(home)).rejects.toThrow(/PROFILE_DESTINATION_CONFLICT/);

    expect(readFileSync(join(profile, "package.json"), "utf8")).toBe("not the fixture\n");
    expect(readFileSync(extra, "utf8")).toBe("keep me\n");
    // The refused run released its own lock on the way out.
    expect(existsSync(join(home, ".guard-materialize.lock"))).toBe(false);
  });

  /** The console fixtures as they ship in this tree. */
  const signinFixture = (name: string): string =>
    readFileSync(fileURLToPath(new URL(`./profiles/factory-console-signin/${name}`, import.meta.url)), "utf8");

  /** The generated package form: the fixture document with the given pin in `engines.dsh`. */
  const pinnedSigninPackage = (fixture: string, pin: string = DSH_PIN.version): string => {
    const document = JSON.parse(fixture) as { engines: Record<string, unknown> };
    document.engines = { ...document.engines, dsh: pin };
    return `${JSON.stringify(document, null, 2)}\n`;
  };

  /** The no-op plug-in P15 replaced, exactly as the previous factory release materialized it. */
  const PREVIOUS_SIGNIN_INDEX = [
    "// Minimal local fixture plug-in: it proves the console profile admits its fifth row and nothing else.",
    "// It imports no dsh package and runs no sign-in behaviour (A-27's protocol is out of this plan).",
    'export const name = "@mstar-factory/dsh-console-signin";',
    "",
    "export function apply() {}",
    "",
  ].join("\n");
  /** The previous release's fixture document, before the pin was substituted into it. */
  const PREVIOUS_SIGNIN_RAW_PACKAGE = `${JSON.stringify({
    name: "@mstar-factory/dsh-console-signin",
    version: "0.0.0",
    private: true,
    type: "module",
    main: "index.js",
    engines: { dsh: "${DSH_PIN.version}" },
  }, null, 2)}\n`;
  /** The previous release's generated form: its pin is literal, so no re-pin can re-render it. */
  const PREVIOUS_SIGNIN_PACKAGE = `${JSON.stringify({
    name: "@mstar-factory/dsh-console-signin",
    version: "0.0.0",
    private: true,
    type: "module",
    main: "index.js",
    engines: { dsh: "0.2.3-alpha.3" },
  }, null, 2)}\n`;

  it("writes the pin into the copied fixture engines", async () => {
    const home = join(base, "home");
    mkdirSync(home);

    await materialize(home);

    const document = JSON.parse(readFileSync(join(home, "profiles", "factory-console", "signin", "package.json"), "utf8")) as {
      engines: { dsh: string };
    };
    expect(document.engines.dsh).toBe(DSH_PIN.version);
  });

  it("syncs the fixture idempotently and leaves no temp or lock behind", async () => {
    const home = join(base, "home");
    const signin = join(home, "profiles", "factory-console", "signin");
    mkdirSync(home);

    await materialize(home);
    const first = readFileSync(join(signin, "package.json"), "utf8");
    await materialize(home);

    expect(readFileSync(join(signin, "package.json"), "utf8")).toBe(first);
    // Both the lock and this run's temp directory are the child's to remove on an ordinary exit.
    expect(readdirSync(home).filter((name) => name.startsWith(".guard-materialize"))).toEqual([]);
    expect(readdirSync(signin).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("upgrades the factory's previous sign-in fixture on the same home and keeps unrelated state", async () => {
    const home = join(base, "home");
    const signin = join(home, "profiles", "factory-console", "signin");
    const credentials = join(home, ".credentials.yaml");
    const unrelated = join(home, "unrelated.log");
    mkdirSync(signin, { recursive: true });
    writeFileSync(join(signin, "index.js"), PREVIOUS_SIGNIN_INDEX);
    writeFileSync(join(signin, "package.json"), PREVIOUS_SIGNIN_PACKAGE);
    writeFileSync(credentials, "version: 1\nrefs: {}\n");
    writeFileSync(unrelated, "keep\n");

    await materialize(home);

    expect(readFileSync(join(signin, "index.js"), "utf8")).toBe(signinFixture("index.js"));
    expect(readFileSync(join(signin, "package.json"), "utf8")).toBe(pinnedSigninPackage(signinFixture("package.json")));
    // The account state and anything the factory does not own survive the upgrade untouched.
    expect(readFileSync(credentials, "utf8")).toBe("version: 1\nrefs: {}\n");
    expect(readFileSync(unrelated, "utf8")).toBe("keep\n");
  });

  it("upgrades a home pinned by an earlier release without re-rendering it with today's pin", () => {
    const home = join(base, "home");
    const signin = join(home, "profiles", "factory-console", "signin");
    mkdirSync(signin, { recursive: true });
    writeFileSync(join(signin, "index.js"), PREVIOUS_SIGNIN_INDEX);
    writeFileSync(join(signin, "package.json"), PREVIOUS_SIGNIN_PACKAGE);

    // The next release's pin differs: the document the earlier one wrote must still be recognized.
    const run = runChild(home, "old-pin", "0.2.3-alpha.4");

    expect(run.status).toBe(0);
    expect(readFileSync(join(signin, "index.js"), "utf8")).toBe(signinFixture("index.js"));
    expect(readFileSync(join(signin, "package.json"), "utf8")).toBe(
      pinnedSigninPackage(signinFixture("package.json"), "0.2.3-alpha.4"),
    );
  });

  it("upgrades a home from this release after a re-pin", () => {
    const home = join(base, "home");
    const signin = join(home, "profiles", "factory-console", "signin");
    mkdirSync(signin, { recursive: true });
    writeFileSync(join(signin, "index.js"), signinFixture("index.js"));
    // The shipped 0.1.0 document: this release writes its own pin literal into it.
    writeFileSync(join(signin, "package.json"), pinnedSigninPackage(signinFixture("package.json"), "0.2.3-alpha.3"));

    // A later release's pin must upgrade this home instead of refusing it as unknown content.
    const run = runChild(home, "bumped-pin", "0.2.3-alpha.4");

    expect(run.status).toBe(0);
    expect(readFileSync(join(signin, "package.json"), "utf8")).toBe(
      pinnedSigninPackage(signinFixture("package.json"), "0.2.3-alpha.4"),
    );
  });

  it("accepts the previous release's raw unpinned package after an interrupted copy", async () => {
    const home = join(base, "home");
    const signin = join(home, "profiles", "factory-console", "signin");
    mkdirSync(signin, { recursive: true });
    writeFileSync(join(signin, "index.js"), PREVIOUS_SIGNIN_INDEX);
    writeFileSync(join(signin, "package.json"), PREVIOUS_SIGNIN_RAW_PACKAGE);

    await materialize(home);

    expect(readFileSync(join(signin, "index.js"), "utf8")).toBe(signinFixture("index.js"));
    expect(readFileSync(join(signin, "package.json"), "utf8")).toBe(pinnedSigninPackage(signinFixture("package.json")));
  });

  it("refuses an unproven generated package before it upgrades the sign-in files", async () => {
    const home = join(base, "home");
    const signin = join(home, "profiles", "factory-console", "signin");
    const unknownPackage = PREVIOUS_SIGNIN_PACKAGE.replace("0.2.3-alpha.3", "0.2.3-alpha.9");
    mkdirSync(signin, { recursive: true });
    writeFileSync(join(signin, "index.js"), PREVIOUS_SIGNIN_INDEX);
    writeFileSync(join(signin, "package.json"), unknownPackage);

    await expect(materialize(home)).rejects.toThrow(/PROFILE_DESTINATION_CONFLICT/);

    // The predecessor decision came first: no file of the sign-in tree was half-upgraded.
    expect(readFileSync(join(signin, "index.js"), "utf8")).toBe(PREVIOUS_SIGNIN_INDEX);
    expect(readFileSync(join(signin, "package.json"), "utf8")).toBe(unknownPackage);
  });

  it("still refuses a sign-in file it cannot prove is the factory's", async () => {
    const home = join(base, "home");
    const signin = join(home, "profiles", "factory-console", "signin");
    mkdirSync(signin, { recursive: true });
    writeFileSync(join(signin, "index.js"), "export function apply() {}\n");

    await expect(materialize(home)).rejects.toThrow(/PROFILE_DESTINATION_CONFLICT/);

    expect(readFileSync(join(signin, "index.js"), "utf8")).toBe("export function apply() {}\n");
    expect(existsSync(join(home, ".guard-materialize.lock"))).toBe(false);
  });

  it("still refuses an unrelated entry inside the sign-in tree", async () => {
    const home = join(base, "home");
    const signin = join(home, "profiles", "factory-console", "signin");
    mkdirSync(signin, { recursive: true });
    writeFileSync(join(signin, "notes.txt"), "keep\n");

    await expect(materialize(home)).rejects.toThrow(/PROFILE_DESTINATION_CONFLICT/);

    expect(readFileSync(join(signin, "notes.txt"), "utf8")).toBe("keep\n");
  });

  it("refuses a destination symlink without writing through it", async () => {
    const home = join(base, "home");
    const outside = join(base, "outside.json");
    const signin = join(home, "profiles", "factory-console", "signin");
    mkdirSync(signin, { recursive: true });
    writeFileSync(outside, "safe");
    symlinkSync(outside, join(signin, "package.json"));

    await expect(materialize(home)).rejects.toBeInstanceOf(TargetInvalidError);

    expect(readFileSync(outside, "utf8")).toBe("safe");
    // A symlink is not a regular destination: it is refused, never replaced or followed.
    expect(readdirSync(join(home, "profiles", "factory-console", "signin")).includes("package.json")).toBe(true);
    expect(existsSync(join(home, ".guard-materialize.lock"))).toBe(false);
  });

  it("refuses an already-aborted copy before it creates a lock or a child", async () => {
    const home = join(base, "home");
    mkdirSync(home);
    const handle = openHome(homeIdentity(home));
    try {
      await expect(materializeConsoleProfile(handle, process.execPath, AbortSignal.abort())).rejects.toThrow(/CANCELLED/);
      expect(readdirSync(home)).toEqual([]);
    } finally {
      handle.close();
    }
  });

  it("cancels an in-flight copy only after the writer is joined and removes its artifacts", async () => {
    const home = join(base, "home");
    mkdirSync(home);
    const hook = mkdtempSync(join(os.tmpdir(), "dsh-materialize-hook-"));
    const handle = openHome(homeIdentity(home));
    // The child's own artifacts: the token lock and the run-specific temp directory.
    const artifacts = (): string[] => readdirSync(home).filter((name) => name.startsWith(".guard-materialize"));
    const controller = new AbortController();
    let settled: Promise<Observed<void>> | undefined;
    try {
      // Handlers attach at launch: a rejection before the marker appears can never go unhandled.
      settled = materializeConsoleProfile(handle, process.execPath, controller.signal, {
        timeoutMs: 20_000,
        env: { NODE_ENV: "test", MSTAR_MATERIALIZE_HOOK: hook },
      }).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      const marker = join(hook, "bound");
      await waitForFile(marker);
      // Premise: the copy holds the lock and a temp directory before the cancel lands.
      expect(artifacts()).toContain(".guard-materialize.lock");
      expect(artifacts().some((name) => name.startsWith(".guard-materialize.tmp-"))).toBe(true);
      const childPid = hookPid(marker);

      controller.abort();
      const outcome = await settled;
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.error).toBeInstanceOf(TargetInvalidError);
      expect((outcome.error as Error).message).toMatch(/CANCELLED/);
      // The child ignores SIGTERM while hooked, so this observes the supervisor's kill-and-join,
      // not a signal death: it is gone the moment the cancellation settles, before any home cleanup.
      expect(pidAlive(childPid)).toBe(false);
      expect(artifacts()).toEqual([]);
      // The recovered lock and temp directory leave the home usable for the next run.
      await materialize(home);
      expect(existsSync(join(home, "profiles", "factory-console", "signin", "package.json"))).toBe(true);
    } finally {
      // One teardown owner: abort is idempotent, and the settlement is joined before the home or the
      // hook directory is removed — even when an assertion above failed with the copy still in flight.
      controller.abort();
      await settled;
      handle.close();
      rmSync(hook, { recursive: true, force: true });
    }
  }, 30_000);

  it("bounds an in-flight copy, recovers its artifacts and allows a retry", async () => {
    const home = join(base, "home");
    mkdirSync(home);
    const hook = mkdtempSync(join(os.tmpdir(), "dsh-materialize-hook-"));
    const handle = openHome(homeIdentity(home));
    let done = false;
    let settled: Promise<Observed<void>> | undefined;
    try {
      // An 8 s bound (below the hook's own 10 s refusal) keeps a loaded host's cold start out of a
      // launch race: the marker below is reached long before this deadline, and the test verifies
      // that ordering instead of assuming it.
      settled = materializeConsoleProfile(handle, process.execPath, undefined, {
        timeoutMs: 8_000,
        env: { NODE_ENV: "test", MSTAR_MATERIALIZE_HOOK: hook },
      }).then(
        (value) => {
          done = true;
          return { ok: true as const, value };
        },
        (error: unknown) => {
          done = true;
          return { ok: false as const, error };
        },
      );
      await waitForFile(join(hook, "bound"));
      // Premise: the child reached the hook while the deadline was still pending.
      expect(done).toBe(false);
      expect(readdirSync(home)).toContain(".guard-materialize.lock");
      const childPid = hookPid(join(hook, "bound"));

      const outcome = await settled;
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect((outcome.error as Error).message).toMatch(/MATERIALIZE_FAILED/);
      // A pure deadline stays a bounded materialization failure, and it is settled only after the
      // child is reaped: nothing keeps writing into a home the caller may now remove.
      expect(pidAlive(childPid)).toBe(false);
      expect(readdirSync(home).filter((name) => name.startsWith(".guard-materialize"))).toEqual([]);
      await materialize(home);
      expect(existsSync(join(home, "profiles", "factory-console", "signin", "package.json"))).toBe(true);
    } finally {
      // The deadline owns teardown here, but a failed premise still joins whatever the copy started.
      await settled;
      handle.close();
      rmSync(hook, { recursive: true, force: true });
    }
  }, 30_000);

  it("leaves a foreign staging entry untouched when its exclusive create is refused", () => {
    const home = join(base, "home");
    mkdirSync(home);
    const owner = "collision-staged-run";
    const staged = join(home, `.guard-materialize.lock.${owner}`);
    writeFileSync(staged, "foreign-run");

    const run = runChild(home, owner);

    expect(run.status).toBe(1);
    expect(run.stderr).toContain("HOME_BUSY");
    // A refused `wx` create never owned that name: the foreign entry is exactly as it was, and no
    // lock was taken under the final name.
    expect(readFileSync(staged, "utf8")).toBe("foreign-run");
    expect(existsSync(join(home, ".guard-materialize.lock"))).toBe(false);
  });

  it("leaves a foreign temp directory untouched when its create is refused", () => {
    const home = join(base, "home");
    mkdirSync(home);
    const owner = "collision-temp-run";
    const temp = join(home, `.guard-materialize.tmp-${owner}`);
    mkdirSync(temp);
    writeFileSync(join(temp, "keep.txt"), "foreign\n");

    const run = runChild(home, owner);

    expect(run.status).toBe(1);
    expect(run.stderr).toContain("HOME_BUSY");
    // Refused, never adopted: the foreign directory, its content and the absent witness all stay.
    expect(readFileSync(join(temp, "keep.txt"), "utf8")).toBe("foreign\n");
    expect(existsSync(join(temp, ".owner"))).toBe(false);
    // The lock this run did take is released on the refusal path.
    expect(existsSync(join(home, ".guard-materialize.lock"))).toBe(false);
  });

  it("retains the home and its artifacts when a bounded settlement never observed the writer exit", async () => {
    const home = join(base, "home");
    mkdirSync(home);
    const hook = mkdtempSync(join(os.tmpdir(), "dsh-materialize-hook-"));
    const handle = openHome(homeIdentity(home));
    const approved = handle.identity.path;
    let escaped: unknown;
    try {
      await materializeConsoleProfile(handle, process.execPath, undefined, {
        timeoutMs: 20_000,
        env: { NODE_ENV: "test", MSTAR_MATERIALIZE_HOOK: hook },
        // A forced stdio settlement: the writer is stopped and reaped, but the report carries no
        // leader `exit` event, which is exactly what the shared supervisor reports at its bound.
        collect: async (child) => {
          let premise: unknown;
          try {
            await waitForFile(join(hook, "bound"));
            const present = readdirSync(approved).filter((name) => name.startsWith(".guard-materialize"));
            expect(present).toContain(".guard-materialize.lock");
            expect(present.some((name) => name.startsWith(".guard-materialize.tmp-"))).toBe(true);
          } catch (error) {
            premise = error;
          }
          // Teardown is this seam's own unconditional duty: terminate the real tree, await its
          // supervised exit event and prove the group gone, even when a premise above failed. A
          // teardown that cannot prove either fact is composed with that premise, never reported as
          // a settled run. Only then is the deliberately synthetic collection supplied to the gate.
          child.terminate("SIGKILL");
          await child.exited;
          const group = await awaitTreeGone(child.pid, { timeoutMs: 2_000 });
          const problems = [
            ...(premise === undefined ? [] : [`premise: ${premise instanceof Error ? premise.message : String(premise)}`]),
            ...(child.exitedObserved ? [] : ["the writer's exit was not observed"]),
            ...(group === "gone" ? [] : [`group ${child.pid} is ${group}`]),
          ];
          if (problems.length > 0) throw new Error(`forced-settlement seam: ${problems.join("; ")}`);
          return {
            exit: { code: null, signal: "SIGKILL" },
            stdout: "",
            stderr: "",
            stdoutOversized: false,
            forced: true,
            exitedObserved: false,
            aborted: false,
            descendants: "gone",
            descendantsBeforeReclaim: "gone",
          };
        },
      });
    } catch (cause) {
      escaped = cause;
    } finally {
      handle.close();
      rmSync(hook, { recursive: true, force: true });
    }

    // A teardown or premise failure of this seam is not a product refusal: it escapes as-is so its
    // own diagnosis survives, and the expected product refusal is checked as a separate fact.
    if (!(escaped instanceof TargetInvalidError)) throw escaped;
    const failure = escaped;
    expect(failure.message).toMatch(/output closed before EOF/);
    // The home and this run's artifacts are recovery evidence, not disposables.
    expect(failure.recovery?.[0]).toBe(approved);
    expect(failure.recovery).toContain(join(approved, ".guard-materialize.lock"));
    expect(failure.recovery?.some((path) => basename(path).startsWith(".guard-materialize.tmp-"))).toBe(true);
    // Recovery paths are a retention veto: no caller may delete this home on their behalf.
    expect(failure.retainHome).toBe(true);
    const artifacts = readdirSync(approved).filter((name) => name.startsWith(".guard-materialize"));
    expect(artifacts).toContain(".guard-materialize.lock");
    expect(artifacts.some((name) => name.startsWith(".guard-materialize.tmp-"))).toBe(true);
  }, 30_000);

  it("does not retain recovery evidence when no writer was ever spawned", async () => {
    const home = join(base, "home");
    mkdirSync(home);
    const handle = openHome(homeIdentity(home));
    try {
      // The approved directory disappears after approval, so the child cannot even be spawned into
      // it: there is no writer whose quiescence could be in question.
      rmSync(home, { recursive: true, force: true });

      const failure = await materializeConsoleProfile(handle, process.execPath).then(
        () => undefined,
        (cause: unknown) => cause as TargetInvalidError,
      );

      expect(failure).toBeInstanceOf(TargetInvalidError);
      expect(failure?.message).toMatch(/MATERIALIZE_FAILED/);
      // Quiescent by construction: no recovery home is claimed for a child that never existed.
      expect(failure?.recovery).toBeUndefined();
      // The vanished name is still reported as cleanup evidence, beside the spawn failure, and it
      // withdraws the enclosing root's deletion authority.
      expect(failure?.cleanup?.join("; ")).toContain("HOME_CHANGED");
      expect(failure?.retainHome).toBe(true);
    } finally {
      handle.close();
    }
  });

  it("retains a token-named temp directory that carries another run's witness", async () => {
    const home = join(base, "home");
    mkdirSync(home);
    const hook = mkdtempSync(join(os.tmpdir(), "dsh-materialize-hook-"));
    const handle = openHome(homeIdentity(home));
    const controller = new AbortController();
    let settled: Promise<Observed<void>> | undefined;
    try {
      settled = materializeConsoleProfile(handle, process.execPath, controller.signal, {
        timeoutMs: 20_000,
        env: { NODE_ENV: "test", MSTAR_MATERIALIZE_HOOK: hook },
      }).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      await waitForFile(join(hook, "bound"));
      const temp = readdirSync(home).find((name) => name.startsWith(".guard-materialize.tmp-"));
      expect(temp).toBeDefined();
      if (temp === undefined) return;
      const tempPath = join(home, temp);
      // The name still matches this run; the acquisition witness does not.
      writeFileSync(join(tempPath, ".owner"), "another-run");

      controller.abort();
      const outcome = await settled;
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      const failure = outcome.error as TargetInvalidError;
      expect(failure.message).toMatch(/CANCELLED/);
      expect(failure.cleanup?.join("; ")).toContain(tempPath);
      // Retained: a same-named directory this run cannot prove it created is never recursively removed.
      expect(readFileSync(join(tempPath, ".owner"), "utf8")).toBe("another-run");
      // A retained artifact is non-disposable evidence, so the enclosing home has to stay too.
      expect(failure.retainHome).toBe(true);
    } finally {
      controller.abort();
      await settled;
      handle.close();
      rmSync(hook, { recursive: true, force: true });
    }
  }, 30_000);

  it("retains a matching temp witness and names its close failure", async () => {
    const home = join(base, "home");
    mkdirSync(home);
    const hook = mkdtempSync(join(os.tmpdir(), "dsh-materialize-hook-"));
    const handle = openHome(homeIdentity(home));
    const approved = handle.identity.path;
    const controller = new AbortController();
    let settled: Promise<Observed<void>> | undefined;
    let witness: { readonly dev: number; readonly ino: number } | undefined;
    try {
      settled = materializeConsoleProfile(handle, process.execPath, controller.signal, {
        timeoutMs: 20_000,
        env: { NODE_ENV: "test", MSTAR_MATERIALIZE_HOOK: hook },
        // The real descriptor is always released; only the matched witness reports a close refusal,
        // so the lock and staging reads keep their own outcomes.
        closeRecord: (fd) => {
          const opened = fstatSync(fd);
          closeSync(fd);
          if (witness !== undefined && opened.dev === witness.dev && opened.ino === witness.ino) {
            throw Object.assign(new Error("EIO: the witness close was refused"), { code: "EIO" });
          }
        },
      }).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      await waitForFile(join(hook, "bound"));
      const temp = readdirSync(approved).find((name) => name.startsWith(".guard-materialize.tmp-"));
      expect(temp).toBeDefined();
      if (temp === undefined) return;
      const tempPath = join(approved, temp);
      // Premise: this run's own witness, carrying the token the temp name already spells. The name
      // matches, so only the close stands between ownership and recursive removal.
      const owner = lstatSync(join(tempPath, ".owner"));
      witness = { dev: owner.dev, ino: owner.ino };
      expect(readFileSync(join(tempPath, ".owner"), "utf8")).toBe(temp.slice(temp.indexOf(".tmp-") + 5));

      controller.abort();
      const outcome = await settled;
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      const failure = outcome.error as TargetInvalidError;
      // The cancellation stays primary; the close is a named secondary reason, not a replacement.
      expect(failure.message).toMatch(/^TARGET_INVALID: CANCELLED: /);
      expect(failure.cleanup).toContain(`${join(tempPath, ".owner")}: close failed: EIO: the witness close was refused; retained`);
      // A matching witness is never reported as a mismatch: only its unproven close is named.
      expect(failure.cleanup?.join("; ")).not.toContain("not this run's acquisition");
      expect(existsSync(tempPath)).toBe(true);
      expect(failure.retainHome).toBe(true);
      // The owned lock this run acquired is actually gone, while the retained temp keeps the home.
      expect(existsSync(join(approved, ".guard-materialize.lock"))).toBe(false);
      // Every enclosing owner honours the veto over the retained witness.
      expect(releaseRoot(base, failure).retained).toBe(true);
      expect(existsSync(tempPath)).toBe(true);
    } finally {
      controller.abort();
      await settled;
      handle.close();
      rmSync(hook, { recursive: true, force: true });
    }
  }, 30_000);

  it("keeps an oversized witness's bounded-read refusal beside its close failure", async () => {
    const home = join(base, "home");
    mkdirSync(home);
    const hook = mkdtempSync(join(os.tmpdir(), "dsh-materialize-hook-"));
    const handle = openHome(homeIdentity(home));
    const approved = handle.identity.path;
    const controller = new AbortController();
    let settled: Promise<Observed<void>> | undefined;
    let witness: { readonly dev: number; readonly ino: number } | undefined;
    try {
      settled = materializeConsoleProfile(handle, process.execPath, controller.signal, {
        timeoutMs: 20_000,
        env: { NODE_ENV: "test", MSTAR_MATERIALIZE_HOOK: hook },
        // The real descriptor is always released; only the witness reports a close refusal.
        closeRecord: (fd) => {
          const opened = fstatSync(fd);
          closeSync(fd);
          if (witness !== undefined && opened.dev === witness.dev && opened.ino === witness.ino) {
            throw Object.assign(new Error("EIO: the witness close was refused"), { code: "EIO" });
          }
        },
      }).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      await waitForFile(join(hook, "bound"));
      const temp = readdirSync(approved).find((name) => name.startsWith(".guard-materialize.tmp-"));
      expect(temp).toBeDefined();
      if (temp === undefined) return;
      const tempPath = join(approved, temp);
      const ownerPath = join(tempPath, ".owner");
      // Premise: a readable but oversized witness. The bounded read refuses it before the close, and
      // the close then fails on the same entry: both reasons must survive together.
      writeFileSync(ownerPath, `${"x".repeat(300)}\n`);
      const owner = lstatSync(ownerPath);
      witness = { dev: owner.dev, ino: owner.ino };

      controller.abort();
      const outcome = await settled;
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      const failure = outcome.error as TargetInvalidError;
      expect(failure.message).toMatch(/^TARGET_INVALID: CANCELLED: /);
      expect(failure.cleanup).toContain(
        `${ownerPath}: not a bounded owner record; close failed: EIO: the witness close was refused; retained`,
      );
      // The refused bytes are never echoed back as evidence.
      expect(failure.cleanup?.join("; ")).not.toContain("x".repeat(300));
      expect(existsSync(tempPath)).toBe(true);
      expect(failure.retainHome).toBe(true);
    } finally {
      controller.abort();
      await settled;
      handle.close();
      rmSync(hook, { recursive: true, force: true });
    }
  }, 30_000);

  it("keeps the primary cancellation beside a cleanup failure", async () => {
    const home = join(base, "home");
    mkdirSync(home);
    const hook = mkdtempSync(join(os.tmpdir(), "dsh-materialize-hook-"));
    const handle = openHome(homeIdentity(home));
    const controller = new AbortController();
    let settled: Promise<Observed<void>> | undefined;
    try {
      settled = materializeConsoleProfile(handle, process.execPath, controller.signal, {
        timeoutMs: 20_000,
        env: { NODE_ENV: "test", MSTAR_MATERIALIZE_HOOK: hook },
      }).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      await waitForFile(join(hook, "bound"));
      const temp = readdirSync(home).find((name) => name.startsWith(".guard-materialize.tmp-"));
      expect(temp).toBeDefined();
      if (temp === undefined) return;
      const tempPath = join(home, temp);
      // A file at the token-named temp path is not this run's directory: cleanup must report it and
      // leave it, while the cancellation stays the primary failure.
      rmSync(tempPath, { recursive: true, force: true });
      writeFileSync(tempPath, "replacement\n");

      controller.abort();
      const outcome = await settled;
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      const failure = outcome.error as TargetInvalidError;
      expect(failure.message).toMatch(/^TARGET_INVALID: CANCELLED: /);
      expect(failure.message).toContain("cleanup:");
      expect(failure.cleanup?.join("; ")).toContain(tempPath);
      expect(readFileSync(tempPath, "utf8")).toBe("replacement\n");
    } finally {
      controller.abort();
      await settled;
      handle.close();
      rmSync(hook, { recursive: true, force: true });
    }
  }, 30_000);

  it.skipIf(isRoot)("keeps the child's copy failure primary and reports its own cleanup failure", async () => {
    const home = join(base, "home");
    mkdirSync(home);
    const hook = mkdtempSync(join(os.tmpdir(), "dsh-materialize-hook-"));
    const handle = openHome(homeIdentity(home));
    const approved = handle.identity.path;
    let tempPath: string | undefined;
    try {
      const failure = await materializeConsoleProfile(handle, process.execPath, undefined, {
        timeoutMs: 20_000,
        env: { NODE_ENV: "test", MSTAR_MATERIALIZE_HOOK: hook },
        // The real child is paused between acquiring its temp directory and copying into it. Removing
        // this run's write permission there makes both the copy and the child's own removal fail;
        // the collected bytes are the child's real stderr, so the parent parses a real diagnostic.
        collect: async (child) => {
          const stdout: Buffer[] = [];
          const stderr: Buffer[] = [];
          child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
          child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
          try {
            await waitForFile(join(hook, "bound"));
            const temp = readdirSync(approved).find((name) => name.startsWith(".guard-materialize.tmp-"));
            if (temp === undefined) throw new Error("the child created no temp directory");
            tempPath = join(approved, temp);
            chmodSync(tempPath, 0o500);
            writeFileSync(join(hook, "bound.resume"), "");
            const exit = await child.exited;
            return {
              exit,
              stdout: Buffer.concat(stdout).toString("utf8"),
              stderr: Buffer.concat(stderr).toString("utf8"),
              stdoutOversized: false,
              forced: false,
              exitedObserved: true,
              aborted: false,
              descendants: "gone",
              descendantsBeforeReclaim: "gone",
            };
          } finally {
            // The child is released and joined on every path, and the owner restores its own mode.
            writeFileSync(join(hook, "bound.resume"), "");
            await child.exited;
            if (tempPath !== undefined) chmodSync(tempPath, 0o700);
          }
        },
      }).then(
        () => undefined,
        (cause: unknown) => cause as TargetInvalidError,
      );

      expect(failure).toBeInstanceOf(TargetInvalidError);
      // The copy failure the child reported stays the primary classification.
      expect(failure?.message).toMatch(/^TARGET_INVALID: MATERIALIZE_FAILED: /);
      expect(failure?.message).toContain("EACCES");
      // The child's own cleanup failure reaches the parent as a separate diagnostic, not a verdict.
      expect(failure?.cleanup?.some((entry) => entry.startsWith("remove ") && entry.includes(".guard-materialize.tmp-"))).toBe(
        true,
      );
      expect(existsSync(join(approved, "profiles", "factory-console"))).toBe(true);
    } finally {
      handle.close();
      if (tempPath !== undefined && existsSync(tempPath)) {
        try {
          chmodSync(tempPath, 0o700);
        } catch {
          // Already removed by the parent's owned cleanup.
        }
      }
      rmSync(hook, { recursive: true, force: true });
    }
  }, 30_000);

  it("refuses a profiles symlink outside the home and writes nothing there", async () => {
    const home = join(base, "home");
    const outside = join(base, "outside");
    mkdirSync(home);
    mkdirSync(outside);
    symlinkSync(outside, join(home, "profiles"));

    await expect(materialize(home)).rejects.toThrow(/PROFILE_DESTINATION_OUTSIDE_HOME/);
    expect(existsSync(join(outside, "factory-console"))).toBe(false);
  });
});
