import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DSH_PIN } from "./pin.ts";
import {
  GENERATION_FILES,
  publishCandidate,
  publishSnapshots,
  recoverSnapshots,
  writeAtomic,
  type Generation,
} from "./snapshot.ts";

let base: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "dsh-snapshot-"));
});

afterEach(() => {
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
    publishSnapshots(generation("a"), { base });

    expect(readdirSync(join(base, "snapshots")).sort()).toEqual([...GENERATION_FILES].sort());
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
    const write = (dir: string, name: string, content: string): void => {
      if (name !== "console.json") writeAtomic(dir, name, content);
    };

    expect(() => publishSnapshots(generation("new"), { base, write })).toThrow(/INCOMPLETE_GENERATION/);

    expect(current("headless.json")).toBe("headless.json:old\n");
    expect(current("console.json")).toBe("console.json:old\n");
  });
});

describe("publishSnapshots backup cleanup", () => {
  it("keeps the new generation and reports the failed backup cleanup", () => {
    publishSnapshots(generation("old"), { base });

    const result = publishSnapshots(generation("new"), {
      base,
      removeBackup: () => {
        throw new Error("EBUSY");
      },
    });

    expect(result.ok).toBe(true);
    expect(result.ok === true && result.warning).toMatch(/BACKUP_CLEANUP_FAILED: EBUSY/);
    expect(current("headless.json")).toBe("headless.json:new\n");
    expect(readdirSync(join(base, "snapshots.backup")).length).toBe(GENERATION_FILES.length);
  });
});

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

describe("publishSnapshots rename repair", () => {
  it("restores the old current when the second rename fails", () => {
    publishSnapshots(generation("old"), { base });

    const result = publishSnapshots(generation("new"), {
      base,
      io: ioFailing((from, to) => from === "snapshots.staging" && to === "snapshots"),
    });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.failure).toBe("RENAME_FAILED");
    expect(current("headless.json")).toBe("headless.json:old\n");
    expect(existsSync(join(base, "snapshots.staging"))).toBe(false);
    expect(existsSync(join(base, "snapshots.backup"))).toBe(false);
  });

  it("promotes staging when the restore also fails", () => {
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

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.failure).toBe("RENAME_FAILED_THEN_PROMOTED");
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
    expect(result.ok === false && result.failure).toBe("CURRENT_ABSENT");
    expect(existsSync(join(base, "snapshots.backup"))).toBe(true);
    expect(existsSync(join(base, "snapshots.staging"))).toBe(true);

    recoverSnapshots({ base });

    expect(current("headless.json")).toBe("headless.json:old\n");
    expect(existsSync(join(base, "snapshots.backup"))).toBe(false);
    expect(existsSync(join(base, "snapshots.staging"))).toBe(false);
  });
});

describe("publishCandidate", () => {
  it("refuses a missing report and touches nothing", () => {
    const result = publishCandidate(join(base, "nothing-here"), { base });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toMatch(/^PUBLISH_REFUSED:/);
    expect(existsSync(join(base, "snapshots"))).toBe(false);
  });

  it("refuses an unparsable report", () => {
    const dir = join(base, "evidence");
    mkdirSync(dir);
    writeFileSync(join(dir, "phase0-report.json"), "{not json");

    expect(publishCandidate(dir, { base }).ok).toBe(false);
    expect(existsSync(join(base, "snapshots"))).toBe(false);
  });

  it("refuses a non-go report, an incomplete candidate and a wrong pin without touching the report", () => {
    const cases: readonly { report: unknown; files?: readonly string[]; pin?: (name: string) => string }[] = [
      { report: { go: false, candidate: { complete: true } } },
      { report: { go: true, candidate: { complete: false } } },
      { report: validReport, files: ["headless.json"] },
      { report: validReport, pin: (name) => pinned(name).replace(DSH_PIN.version, "0.0.0") },
    ];
    for (const item of cases) {
      rmSync(join(base, "evidence"), { recursive: true, force: true });
      const dir = evidence(item.report, item.files ?? GENERATION_FILES, item.pin ?? pinned);
      const reportBefore = readFileSync(join(dir, "phase0-report.json"), "utf8");

      const result = publishCandidate(dir, { base });

      expect(result.ok).toBe(false);
      expect(result.ok === false && result.reason).toMatch(/^PUBLISH_REFUSED:/);
      expect(existsSync(join(base, "snapshots"))).toBe(false);
      expect(readFileSync(join(dir, "phase0-report.json"), "utf8")).toBe(reportBefore);
    }
  });

  it("refuses while .publish-block exists, even beside a go: true report", () => {
    const dir = evidence(validReport);
    writeFileSync(join(dir, ".publish-block"), "in progress\n");
    const reportBefore = readFileSync(join(dir, "phase0-report.json"), "utf8");

    const result = publishCandidate(dir, { base });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toMatch(/PUBLISH_REFUSED: \.publish-block/);
    expect(existsSync(join(base, "snapshots"))).toBe(false);
    expect(readFileSync(join(dir, "phase0-report.json"), "utf8")).toBe(reportBefore);
    expect(existsSync(join(dir, ".publish-block"))).toBe(true);
  });

  it("publishes a valid candidate and leaves the report as written", () => {
    const dir = evidence(validReport);
    const reportBefore = readFileSync(join(dir, "phase0-report.json"), "utf8");

    expect(publishCandidate(dir, { base })).toEqual({ ok: true });

    expect(readdirSync(join(base, "snapshots")).sort()).toEqual([...GENERATION_FILES].sort());
    expect(existsSync(join(base, "snapshots.staging"))).toBe(false);
    expect(existsSync(join(base, "snapshots.backup"))).toBe(false);
    expect(readFileSync(join(dir, "phase0-report.json"), "utf8")).toBe(reportBefore);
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
});
