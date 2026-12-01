import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DSH_PIN } from "./pin.ts";
import {
  acquireLock,
  childState,
  formatPublishResult,
  GENERATION_FILES,
  lockPath,
  publishCandidate,
  publishSnapshots,
  recoverSnapshots,
  releaseLock,
  removeRoot,
  writeAtomic,
  type Generation,
} from "./snapshot.ts";

let base: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "dsh-snapshot-"));
});

afterEach(() => {
  // A lock lives in the OS temp directory, so removing the test directory does not remove it.
  rmSync(lockPath(base), { force: true });
  rmSync(lockPath(join(base, "evidence")), { force: true });
  rmSync(base, { recursive: true, force: true });
});

const generation = (tag: string): Generation =>
  Object.fromEntries(GENERATION_FILES.map((name) => [name, `${name}:${tag}\n`])) as Generation;

const current = (name: (typeof GENERATION_FILES)[number]): string => readFileSync(join(base, "snapshots", name), "utf8");

const pinned = (name: string): string =>
  name === "sdk-closure.json"
    ? JSON.stringify({ pin: DSH_PIN.version, rows: [] }, null, 2) + "\n"
    : JSON.stringify({ $snapshot: { pin: DSH_PIN.version, profile: name }, config: [] }, null, 2) + "\n";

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
  it("leaves no temporary file when the rename fails", () => {
    const dir = join(base, "out");
    mkdirSync(dir);
    mkdirSync(join(dir, "x.json")); // a directory cannot be replaced by a file rename

    expect(() => writeAtomic(dir, "x.json", "x")).toThrow();

    expect(readdirSync(dir)).toEqual(["x.json"]);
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
      { report: validReport, pin: (name) => pinned(name).replace(DSH_PIN.version, "0.0.0"), expected: /carries pin 0\.0\.0/ },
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

      const result = publishCandidate(dir, { base });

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

    const first = publishCandidate(dir, { base });

    expect(first).toEqual({ ok: true });
    expect(readdirSync(join(base, "snapshots")).sort()).toEqual(fourNames);
    expect(existsSync(join(dir, "phase0-report.json"))).toBe(false);
    expect(existsSync(join(dir, "phase0-report.json.published"))).toBe(true);
    expect(existsSync(join(dir, "candidate"))).toBe(false);
    expect(existsSync(join(dir, "candidate.published"))).toBe(true);

    const replay = publishCandidate(dir, { base });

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
    expect(existsSync(lockPath(base))).toBe(true);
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
      lock: {
        rm: () => {
          throw new Error("EACCES: permission denied");
        },
      },
    });

    expect(result).toEqual({ ok: true, lockWarning: "LOCK_RELEASE_FAILED: RELEASE_FAILED: EACCES: permission denied" });
    expect(formatPublishResult(result)).toEqual(["WARN: LOCK_RELEASE_FAILED: RELEASE_FAILED: EACCES: permission denied"]);
    expect(existsSync(lockPath(dir))).toBe(true);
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

    expect(publishCandidate(dir, { base })).toEqual({ ok: false, reason: "PUBLISH_REFUSED: REPORT_CONSUMED" });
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

describe("childState", () => {
  it("treats only ESRCH as gone", () => {
    const throwing = (code: string) => () => {
      const error = new Error(code);
      Object.assign(error, { code });
      throw error;
    };

    expect(childState(7411, throwing("ESRCH"))).toBe("gone");
    expect(childState(7411, throwing("EPERM"))).toBe("unverified");
    expect(childState(7411, throwing("EINVAL"))).toBe("unverified");
    expect(childState(7411, () => true)).toBe("alive");
  });
});
