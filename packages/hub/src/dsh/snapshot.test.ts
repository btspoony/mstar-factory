import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  GENERATION_FILES,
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
