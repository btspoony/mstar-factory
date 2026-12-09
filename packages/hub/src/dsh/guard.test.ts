import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { factoryId } from "@mstar-factory/node";
import { DshRunError, assertDsh, baselineViolations, checkTarget, generationViolation, guardedEnv, productionRun, type GuardViolation } from "./guard.ts";
import { awaitTreeGone } from "./process.ts";
import { DSH_PIN, type DshTarget, type ProfileId, type RunDsh } from "./pin.ts";
import * as snapshot from "./snapshot.ts";
import type { NormalizedTree } from "./yaml.ts";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const created: string[] = [];
let testLockRoot = "";
let previousLockDir: string | undefined;

beforeAll(() => {
  testLockRoot = mkdtempSync(join(tmpdir(), "dsh-guard-locks-"));
  previousLockDir = process.env["MSTAR_LOCK_DIR"];
  process.env["MSTAR_LOCK_DIR"] = testLockRoot;
});

afterAll(() => {
  // Owner-safe: only this suite's isolated lock root is removed, never the production ~/.cache/mstar.
  rmSync(testLockRoot, { recursive: true, force: true });
  if (previousLockDir === undefined) delete process.env["MSTAR_LOCK_DIR"];
  else process.env["MSTAR_LOCK_DIR"] = previousLockDir;
});

function directory(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

/**
 * Materializer children still running. The runner hook owns them, because a timed-out body never
 * reaches its own `finally` and the directories below are removed right after this hook.
 */
const materializers = new Set<MaterializerRun>();
/** Checks that need the hook's teardown first; the hook throws their failures. */
const afterTeardown: (() => void)[] = [];

afterEach(async () => {
  // Kill and await every child before the directories disappear: a survivor must not write into a
  // home this hook has already removed.
  for (const run of materializers) await stopMaterializer(run);
  try {
    // The queued checks run while the homes still exist, so "no write after teardown" is observable
    // rather than inferred from a directory this hook has already deleted.
    for (const check of afterTeardown.splice(0)) check();
  } finally {
    // A throwing check must not strand the directories: removal runs on every path.
    for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
  }
});

function target(overrides: Partial<DshTarget> = {}, home = directory("dsh-guard-")): DshTarget {
  const executable = join(home, "lib", "bin.js");
  mkdirSync(join(home, "lib"), { recursive: true });
  writeFileSync(executable, "");
  return { executable, node: process.execPath, dshHome: home, ...overrides };
}

function committedTree(profile: ProfileId): NormalizedTree {
  return (JSON.parse(readFileSync(new URL(`./snapshots/${profile}.json`, import.meta.url), "utf8")) as { config: NormalizedTree }).config;
}

interface SnapshotRow {
  id: string;
  name?: string;
  disabled?: boolean;
  config?: Record<string, unknown>;
}

function committedRows(profile: ProfileId): SnapshotRow[] {
  // The committed snapshot's row shape is the contract asserted by contract.test.ts.
  const config = committedTree(profile) as unknown as SnapshotRow[];
  return structuredClone(config);
}

/** A committed row array with one row changed; the rest of the composition is the shipped one. */
function rowDrift(profile: ProfileId, id: string, patch: (row: SnapshotRow) => void): SnapshotRow[] {
  const rows = committedRows(profile);
  patch(rows.find((row) => row.id === id)!);
  return rows;
}

function committedClosure(): Readonly<Record<string, snapshot.SdkDisposition>> {
  const file = JSON.parse(readFileSync(new URL("./snapshots/sdk-closure.json", import.meta.url), "utf8")) as {
    rows: { id: string; disposition: snapshot.SdkDisposition }[];
  };
  return Object.fromEntries(file.rows.map((row) => [row.id, row.disposition]));
}

/** The committed row array with a field flipped; its shape is still a normalized tree. */
function flipped(rows: readonly unknown[]): NormalizedTree {
  return rows as NormalizedTree;
}

function committedGeneration(): snapshot.SnapshotGeneration {
  return {
    snapshots: { headless: committedTree("headless"), sdk: committedTree("sdk"), console: committedTree("console") },
    closure: committedClosure(),
  };
}

const DUMP_PROFILE: Readonly<Record<string, ProfileId>> = { headless: "headless", sdk: "sdk", "factory-console": "console" };

interface Call {
  readonly stage: "version" | "dump";
  readonly args: readonly string[];
}

function fakeRun(calls: Call[], dumps: Partial<Record<ProfileId, unknown>> = {}, version: string = DSH_PIN.version): RunDsh {
  return async (stage, args) => {
    calls.push({ stage, args });
    if (stage === "version") return `${version}\n`;
    const profile = DUMP_PROFILE[args[args.indexOf("--profile") + 1] ?? ""];
    if (profile === undefined) throw new Error("fake run: unknown profile");
    return JSON.stringify(dumps[profile] ?? committedTree(profile));
  };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to reject");
}

function runError(error: unknown): DshRunError {
  if (error instanceof DshRunError) return error;
  throw new Error(`expected a DshRunError, got ${String(error)}`);
}

describe("assertDsh", () => {
  it("accepts only the complete exact version output", async () => {
    const calls: Call[] = [];

    const report = await assertDsh(target(), { profiles: ["headless"], run: fakeRun(calls) });

    expect(report.version).toBe(DSH_PIN.version);
    expect(report.ok).toBe(true);
  });

  it.each([`${DSH_PIN.version}-evil`, `dsh ${DSH_PIN.version}`, `v${DSH_PIN.version}`])("rejects %s as not the exact pin", async (reported) => {
    const calls: Call[] = [];

    const report = await assertDsh(target(), { profiles: ["headless"], run: fakeRun(calls, {}, reported) });

    expect(report.violations).toEqual([{ kind: "version", expected: DSH_PIN.version, found: reported }]);
    expect(calls.map((call) => call.stage)).toEqual(["version"]);
  });

  it("reports a boundary violation when the dump enables an L3 tool", async () => {
    const dump = committedRows("headless");
    dump.find((row) => row.id === "tool-bash")!.disabled = false;

    const report = await assertDsh(target(), { profiles: ["headless"], run: fakeRun([], { headless: dump }) });

    expect(report.ok).toBe(false);
    expect(report.violations.filter((violation) => violation.kind === "boundary")).toEqual([
      { kind: "boundary", profile: "headless", rule: "l3-tool-rows-absent-or-disabled", row: "tool-bash", message: expect.any(String) },
      { kind: "boundary", profile: "headless", rule: "stage1-closed-rows", row: "tool-bash", message: expect.any(String) },
    ]);
    expect(report.violations.some((violation) => violation.kind === "snapshot")).toBe(true);
  });

  it("reports a missing required closure row as a boundary violation", async () => {
    const dump = committedRows("sdk").filter((row) => row.id !== "sdk-app-startup");

    const report = await assertDsh(target(), { profiles: ["sdk"], run: fakeRun([], { sdk: dump }) });

    expect(report.violations.filter((violation) => violation.kind === "boundary")).toContainEqual(
      expect.objectContaining({ profile: "sdk", rule: "sdk-additions-closed", row: "sdk-app-startup" }),
    );
  });

  it("reports a launch violation when the process seam throws", async () => {
    const report = await assertDsh(target(), {
      profiles: ["headless"],
      run: async () => {
        throw new DshRunError("EXIT_NONZERO", "dsh exited 1");
      },
    });

    expect(report.ok).toBe(false);
    expect(report.version).toBeNull();
    expect(report.violations).toEqual([{ kind: "launch", stage: "version", code: "EXIT_NONZERO", message: "dsh exited 1" }]);
  });

  it("maps an unparsable dump to BAD_OUTPUT naming the profile", async () => {
    const run: RunDsh = async (stage) => (stage === "version" ? `${DSH_PIN.version}\n` : "- not: yaml: [");

    const report = await assertDsh(target(), { profiles: ["headless"], run });

    expect(report.ok).toBe(false);
    expect(report.violations).toEqual([
      {
        kind: "launch",
        stage: "dump",
        profile: "headless",
        code: "BAD_OUTPUT",
        message: expect.stringContaining("BAD_OUTPUT: unparsable dump"),
      },
    ]);
  });

  it("reports an outliving group beside the stage result", async () => {
    const run: RunDsh = async (stage) =>
      stage === "version" ? `${DSH_PIN.version}\n` : { stdout: JSON.stringify(committedTree("headless")), descendants: "alive" };

    const report = await assertDsh(target(), { profiles: ["headless"], run });

    expect(report.profiles).toEqual([{ id: "headless", ok: false }]);
    expect(report.violations).toEqual([
      {
        kind: "launch",
        stage: "dump",
        profile: "headless",
        code: "DESCENDANTS_ALIVE",
        message: expect.stringContaining("DESCENDANTS_ALIVE"),
      },
    ]);
  });

  it("reports a descendant beside a malformed dump", async () => {
    const run: RunDsh = async (stage) =>
      stage === "version" ? `${DSH_PIN.version}\n` : { stdout: "- not: yaml: [", descendants: "alive" };

    const report = await assertDsh(target(), { profiles: ["headless"], run });

    expect(report.violations).toEqual([
      {
        kind: "launch",
        stage: "dump",
        profile: "headless",
        code: "BAD_OUTPUT",
        message: expect.stringContaining("BAD_OUTPUT: unparsable dump"),
      },
      {
        kind: "launch",
        stage: "dump",
        profile: "headless",
        code: "DESCENDANTS_ALIVE",
        message: expect.stringContaining("DESCENDANTS_ALIVE"),
      },
    ]);
  });

  it("reports a descendant beside a failed dump stage", async () => {
    const run: RunDsh = async (stage) => {
      if (stage === "version") return `${DSH_PIN.version}\n`;
      throw new DshRunError("TIMEOUT", "TIMEOUT: dump", "unverified");
    };

    const report = await assertDsh(target(), { profiles: ["headless"], run });

    expect(report.violations).toEqual([
      { kind: "launch", stage: "dump", profile: "headless", code: "TIMEOUT", message: "TIMEOUT: dump" },
      {
        kind: "launch",
        stage: "dump",
        profile: "headless",
        code: "DESCENDANTS_ALIVE",
        message: expect.stringContaining("unverified"),
      },
    ]);
  });

  it("reports a descendant beside a failed version stage", async () => {
    const run: RunDsh = async () => {
      throw new DshRunError("EXIT_NONZERO", "EXIT_NONZERO: boom", "alive");
    };

    const report = await assertDsh(target(), { profiles: ["headless"], run });

    expect(report.violations).toEqual([
      { kind: "launch", stage: "version", code: "EXIT_NONZERO", message: "EXIT_NONZERO: boom" },
      { kind: "launch", stage: "version", code: "DESCENDANTS_ALIVE", message: expect.stringContaining("alive") },
    ]);
  });

  it("refuses a relative target path without starting a process", async () => {
    const calls: Call[] = [];

    const report = await assertDsh(target({ executable: "lib/bin.js" }), { run: fakeRun(calls) });

    expect(report.violations).toEqual([
      { kind: "launch", stage: "version", code: "TARGET_INVALID", message: expect.stringContaining("TARGET_INVALID") },
    ]);
    expect(calls).toEqual([]);
  });

  it("refuses the filesystem root as the dsh home before materializing or launching", async () => {
    const calls: Call[] = [];
    const materialized: string[] = [];

    const report = await assertDsh(target({ dshHome: parse(tmpdir()).root }), {
      profiles: ["console"],
      run: fakeRun(calls),
      // Inert on purpose: a root approval regression must fail here, never copy into the host root.
      materialize: async (home) => {
        materialized.push(home.identity.path);
      },
    });

    // The seam must stay unreached; asserting it first keeps a regression from hiding behind a diff.
    expect(materialized).toEqual([]);
    expect(report.violations).toEqual([
      {
        kind: "launch",
        stage: "version",
        code: "TARGET_INVALID",
        message: expect.stringContaining("filesystem root"),
      },
    ]);
    expect(calls).toEqual([]);
  });

  it("refuses the real home as the dsh home without starting a process", async () => {
    const calls: Call[] = [];

    const report = await assertDsh(target({ dshHome: snapshot.accountHome() }), { run: fakeRun(calls) });

    expect(report.violations[0]).toMatchObject({
      kind: "launch",
      code: "TARGET_INVALID",
      message: expect.stringContaining("FORBIDDEN_DSH_HOME"),
    });
    expect(calls).toEqual([]);
  });

  it("uses the injected account home, not HOME", () => {
    const account = directory("dsh-account-");
    const homeEnv = directory("dsh-home-env-");
    const insideAccount = join(account, "nested");
    const insideHome = join(homeEnv, "nested");
    mkdirSync(insideAccount, { recursive: true });
    mkdirSync(insideHome, { recursive: true });
    const previous = process.env["HOME"];
    process.env["HOME"] = homeEnv;
    try {
      const refused = checkTarget(target({ dshHome: insideAccount }), () => account);
      expect(refused.ok).toBe(false);
      expect(refused.ok === false && refused.violation).toMatchObject({
        code: "TARGET_INVALID",
        message: expect.stringContaining("FORBIDDEN_DSH_HOME"),
      });

      // A home below HOME but outside the account home is accepted: HOME does not move the identity.
      expect(checkTarget(target({ dshHome: insideHome }), () => account).ok).toBe(true);
    } finally {
      if (previous === undefined) delete process.env["HOME"];
      else process.env["HOME"] = previous;
    }
  });

  it("fails closed when the account home is throwing or relative", () => {
    const throwing = checkTarget(target(), () => {
      throw new Error("no user");
    });
    expect(throwing.ok).toBe(false);
    expect(throwing).toMatchObject({ ok: false, violation: { message: expect.stringContaining("TARGET_INVALID: HOME_UNRESOLVED") } });

    const relative = checkTarget(target(), () => "relative/home");
    expect(relative.ok).toBe(false);
    expect(relative).toMatchObject({ ok: false, violation: { message: expect.stringContaining("TARGET_INVALID: HOME_UNRESOLVED") } });
  });

  it("refuses a descendant of a symlinked canonical ~/.dsh with zero process calls", async () => {
    const account = directory("dsh-account-");
    const external = join(directory("dsh-external-"), "dsh");
    const nested = join(external, "profiles", "x");
    mkdirSync(nested, { recursive: true });
    symlinkSync(external, join(account, ".dsh"));
    const alias = join(directory("dsh-alias-"), "nested");
    symlinkSync(nested, alias);
    const calls: Call[] = [];

    for (const dshHome of [nested, alias]) {
      const checked = checkTarget(target({ dshHome }), () => account);
      expect(checked.ok).toBe(false);
      expect(checked).toMatchObject({ ok: false, violation: { message: expect.stringContaining("FORBIDDEN_DSH_HOME") } });
      expect(existsSync(join(dshHome, "profiles"))).toBe(false);
    }

    expect(calls).toEqual([]);
  });

  it("refuses a symlink alias of the real home without starting a process", async () => {
    const alias = join(directory("dsh-alias-"), "home");
    symlinkSync(snapshot.accountHome(), alias);
    const calls: Call[] = [];

    const report = await assertDsh(target({ dshHome: alias }), { run: fakeRun(calls) });

    expect(report.violations[0]).toMatchObject({
      kind: "launch",
      code: "TARGET_INVALID",
      message: expect.stringContaining("FORBIDDEN_DSH_HOME"),
    });
    expect(calls).toEqual([]);
  });

  it("materializes the console profile into the isolated home and passes it", async () => {
    const home = directory("dsh-guard-");

    const report = await assertDsh(target({}, home), { profiles: ["console"], run: fakeRun([]) });

    expect(report.ok).toBe(true);
    expect(report.profiles).toEqual([{ id: "console", ok: true }]);
    expect(existsSync(join(home, "profiles", "factory-console", "package.json"))).toBe(true);
  });

  it("runs the console dump after a successful materialization", async () => {
    const calls: Call[] = [];

    const report = await assertDsh(target(), { profiles: ["console"], run: fakeRun(calls), materialize: async () => {} });

    expect(report.profiles).toEqual([{ id: "console", ok: true }]);
    expect(calls.map((call) => call.stage)).toEqual(["version", "dump"]);
  });

  it("accepts an absent console profiles directory and creates it inside the home", async () => {
    const home = directory("dsh-guard-");

    const report = await assertDsh(target({}, home), { profiles: ["console"], run: fakeRun([]) });

    expect(report.ok).toBe(true);
    expect(existsSync(join(home, "profiles"))).toBe(true);
  });

  it("refuses a profiles destination that resolves outside the home", async () => {
    const home = directory("dsh-guard-");
    const canonicalHome = realpathSync(home);
    const outside = directory("dsh-outside-");
    symlinkSync(outside, join(home, "profiles"));
    const calls: Call[] = [];

    const report = await assertDsh(target({}, home), { profiles: ["console"], run: fakeRun(calls) });

    expect(report.violations).toEqual([
      {
        kind: "launch",
        stage: "version",
        code: "TARGET_INVALID",
        message: expect.stringContaining(`PROFILE_DESTINATION_OUTSIDE_HOME: ${join(canonicalHome, "profiles")} resolves to`),
      },
    ]);
    expect(calls).toEqual([]);
    expect(existsSync(join(outside, "factory-console"))).toBe(false);
  });

  it("refuses a console profile destination that resolves outside the home", async () => {
    const home = directory("dsh-guard-");
    const canonicalHome = realpathSync(home);
    const outside = directory("dsh-outside-");
    mkdirSync(join(home, "profiles"));
    symlinkSync(outside, join(home, "profiles", "factory-console"));
    const calls: Call[] = [];

    const report = await assertDsh(target({}, home), { profiles: ["console"], run: fakeRun(calls) });

    expect(report.violations[0]).toMatchObject({
      kind: "launch",
      stage: "version",
      code: "TARGET_INVALID",
      message: expect.stringContaining(`PROFILE_DESTINATION_OUTSIDE_HOME: ${join(canonicalHome, "profiles", "factory-console")} resolves to`),
    });
    expect(calls).toEqual([]);
    expect(existsSync(join(outside, "factory-console"))).toBe(false);
  });

  it("refuses a console copy after the approved home is relocated onto the same inode", async () => {
    const home = directory("dsh-guard-");
    const moved = join(directory("dsh-moved-"), "home");
    const run: RunDsh = async (stage) => {
      if (stage === "version") {
        renameSync(home, moved);
        symlinkSync(moved, home);
        return `${DSH_PIN.version}\n`;
      }
      return JSON.stringify(committedTree("console"));
    };

    const report = await assertDsh(target({}, home), { profiles: ["console"], run });

    // Same inode, different canonical path: the approved name no longer resolves to it.
    expect(report.violations).toEqual([
      {
        kind: "launch",
        stage: "dump",
        profile: "console",
        code: "TARGET_INVALID",
        message: expect.stringContaining("HOME_CHANGED"),
      },
    ]);
    expect(existsSync(join(moved, "profiles"))).toBe(false);
  });

  it("refuses a replacement interleaved after the child bound the approved directory", async () => {
    const home = directory("dsh-guard-");
    const run: RunDsh = async (stage) => (stage === "version" ? `${DSH_PIN.version}\n` : JSON.stringify(committedTree("console")));
    let copied = false;

    const report = await assertDsh(target({}, home), {
      profiles: ["console"],
      run,
      // The child binds the approved directory, copies and exits; the name is replaced after that
      // bind and before the guard's post-check. Everything the child wrote stayed on the held inode.
      materialize: async (handle) => {
        await snapshot.materializeConsoleProfile(handle, process.execPath);
        copied = existsSync(join(home, "profiles", "factory-console", "package.json"));
        rmSync(home, { recursive: true, force: true });
        mkdirSync(home);
        writeFileSync(join(home, "replacement.txt"), "not the approved home\n");
      },
    });

    expect(copied).toBe(true);
    expect(report.ok).toBe(false);
    expect(report.violations).toEqual([
      {
        kind: "launch",
        stage: "dump",
        profile: "console",
        code: "TARGET_INVALID",
        message: expect.stringContaining("HOME_CHANGED"),
      },
    ]);
    // The caller's own identity check carries the veto: no enclosing disposer may delete the
    // replacement it just refused.
    expect(report.retainHome).toBe(true);
    expect(report.cleanup).toEqual([expect.stringContaining("HOME_CHANGED")]);
    // The replacement target received nothing, and its own contents are preserved.
    expect(readdirSync(home)).toEqual(["replacement.txt"]);
    expect(readFileSync(join(home, "replacement.txt"), "utf8")).toBe("not the approved home\n");
  });

  it("refuses a console copy after the approved home is replaced", async () => {
    const home = directory("dsh-guard-");
    const run: RunDsh = async (stage) => {
      if (stage === "version") {
        rmSync(home, { recursive: true, force: true });
        mkdirSync(home);
        return `${DSH_PIN.version}\n`;
      }
      return JSON.stringify(committedTree("console"));
    };

    const report = await assertDsh(target({}, home), { profiles: ["console"], run });

    expect(report.violations).toEqual([
      {
        kind: "launch",
        stage: "dump",
        profile: "console",
        code: "TARGET_INVALID",
        message: expect.stringContaining("HOME_CHANGED"),
      },
    ]);
    expect(existsSync(join(home, "profiles"))).toBe(false);
  });

  it("refuses a same-device, same-inode, same-creation-time replacement", async () => {
    const home = directory("dsh-guard-");
    const canonicalHome = realpathSync(home);
    const approved = statSync(canonicalHome);
    // Reads made after the replacement report exactly the approved tuple, including its creation
    // time: the stat comparison alone would accept this directory. Only the held fd can refuse it.
    let replaced = false;
    const run: RunDsh = async (stage) => {
      if (stage === "version") {
        rmSync(home, { recursive: true, force: true });
        mkdirSync(home);
        replaced = true;
        return `${DSH_PIN.version}\n`;
      }
      return JSON.stringify(committedTree("console"));
    };

    vi.resetModules();
    vi.doMock("node:fs", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs")>();
      const stat = ((path: string, options?: unknown) => {
        const stats = actual.statSync(path, options as never) as Stats;
        if (path !== canonicalHome || !replaced) return stats;
        return new Proxy(stats, {
          get: (target, property, receiver) =>
            property === "dev"
              ? approved.dev
              : property === "ino"
                ? approved.ino
                : property === "birthtimeMs"
                  ? approved.birthtimeMs
                  : Reflect.get(target, property, receiver),
        });
      }) as unknown as typeof actual.statSync;
      return { ...actual, statSync: stat };
    });
    try {
      const guard = await import("./guard.ts");
      const report = await guard.assertDsh(target({}, home), { profiles: ["console"], run });

      expect(report.violations).toEqual([
        {
          kind: "launch",
          stage: "dump",
          profile: "console",
          code: "TARGET_INVALID",
          message: expect.stringContaining("HOME_CHANGED"),
        },
      ]);
      expect(existsSync(join(home, "profiles"))).toBe(false);
    } finally {
      vi.doUnmock("node:fs");
      vi.resetModules();
    }
  });

  it("closes the approved handle on success and on a failed stage", async () => {
    const closures: number[] = [];
    const open = (approved: snapshot.HomeIdentity): snapshot.HomeHandle => {
      closures.push(0);
      return {
        identity: approved,
        fd: -1,
        close: () => {
          closures[closures.length - 1] = (closures[closures.length - 1] ?? 0) + 1;
        },
      };
    };

    const failed = await assertDsh(target(), {
      profiles: ["headless"],
      open,
      run: async () => {
        throw new DshRunError("EXIT_NONZERO", "EXIT_NONZERO: boom");
      },
    });
    const passed = await assertDsh(target(), { profiles: ["headless"], open, run: fakeRun([]) });

    expect(failed.ok).toBe(false);
    expect(passed.ok).toBe(true);
    expect(closures).toEqual([1, 1]);
  });

  it("reports a home that cannot be pinned as TARGET_INVALID", async () => {
    const report = await assertDsh(target(), {
      profiles: ["headless"],
      run: fakeRun([]),
      open: () => {
        throw new snapshot.TargetInvalidError("TARGET_INVALID: HOME_CHANGED: gone");
      },
    });

    expect(report.violations).toEqual([
      { kind: "launch", stage: "version", code: "TARGET_INVALID", message: "TARGET_INVALID: HOME_CHANGED: gone" },
    ]);
  });

  it("reports a failed console copy as TARGET_INVALID while the other profiles still dump", async () => {
    const home = directory("dsh-guard-");
    mkdirSync(join(home, "profiles"));
    writeFileSync(join(home, "profiles", "factory-console"), "blocked");
    const calls: Call[] = [];

    const report = await assertDsh(target({}, home), { run: fakeRun(calls) });

    expect(report.profiles).toEqual([
      { id: "headless", ok: true },
      { id: "sdk", ok: true },
      { id: "console", ok: false },
    ]);
    expect(report.violations).toEqual([
      { kind: "launch", stage: "dump", profile: "console", code: "TARGET_INVALID", message: expect.stringContaining("TARGET_INVALID") },
    ]);
    expect(calls.map((call) => call.stage)).toEqual(["version", "dump", "dump"]);
  });

  it("reports a HOME_BUSY materialization failure as TARGET_INVALID without dumping", async () => {
    const calls: Call[] = [];

    const report = await assertDsh(target(), {
      profiles: ["console"],
      run: fakeRun(calls),
      materialize: async () => {
        throw new Error("HOME_BUSY: held by pid 1");
      },
    });

    expect(report.profiles).toEqual([{ id: "console", ok: false }]);
    expect(report.violations).toEqual([
      {
        kind: "launch",
        stage: "dump",
        profile: "console",
        code: "TARGET_INVALID",
        message: "TARGET_INVALID: MATERIALIZE_FAILED: HOME_BUSY: held by pid 1",
      },
    ]);
    expect(calls.some((call) => call.stage === "dump")).toBe(false);
  });

  it("returns BASELINE boundary violations before starting a process", async () => {
    const headless = flipped(committedRows("headless").map((row) => (row.id === "credentials" ? { ...row, disabled: true } : row)));
    const tampered: snapshot.SnapshotGeneration = { snapshots: { headless, sdk: [], console: [] }, closure: committedClosure() };
    // A static import cannot be re-mocked per test; this case needs the guard module loaded with a tampered generation.
    vi.resetModules();
    vi.doMock("./snapshot.ts", () => ({ ...snapshot, loadGeneration: () => tampered }));
    const calls: Call[] = [];
    try {
      const fresh = await import("./guard.ts");
      const report = await fresh.assertDsh(target(), { profiles: ["headless"], run: fakeRun(calls) });

      expect(report.ok).toBe(false);
      expect(report.violations).toEqual([
        { kind: "boundary", profile: "headless", rule: "credential-rows-enabled", row: "credentials", message: expect.stringContaining("BASELINE:") },
      ]);
      expect(calls).toEqual([]);
    } finally {
      vi.doUnmock("./snapshot.ts");
      vi.resetModules();
    }
  });
});

describe("output redaction", () => {
  const sk = `sk-${"A".repeat(24)}`;
  const bearer = `Bearer ${"b".repeat(24)}`;
  const token = randomBytes(32).toString("base64url");

  it("redacts the version output and keeps the version diagnostic", async () => {
    const run: RunDsh = async (stage) => (stage === "version" ? `0.2.3-alpha.1 ${sk}\n` : "");

    const report = await assertDsh(target(), { profiles: ["headless"], run });

    expect(JSON.stringify(report)).not.toContain(sk);
    expect(report.version).toBe("0.2.3-alpha.1 [redacted]");
    expect(JSON.stringify(report)).toContain("0.2.3-alpha.1");
  });

  it("redacts a dump value while keeping the path", async () => {
    const dump = committedRows("headless");
    dump.find((row) => row.id === "timer")!.name = bearer;

    const report = await assertDsh(target(), { profiles: ["headless"], run: fakeRun([], { headless: dump }) });

    expect(JSON.stringify(report)).not.toContain(bearer);
    expect(JSON.stringify(report)).toContain("[timer].name");
    expect(JSON.stringify(report)).toContain("[redacted]");
  });

  it("redacts a token-shaped row id in the path", async () => {
    const dump = committedRows("headless");
    dump.find((row) => row.id === "timer")!.id = token;

    const report = await assertDsh(target(), { profiles: ["headless"], run: fakeRun([], { headless: dump }) });

    expect(JSON.stringify(report)).not.toContain(token);
    expect(JSON.stringify(report)).toContain("[redacted]");
  });

  it("redacts a secret-named key inside a snapshot value", async () => {
    const dump = committedRows("headless");
    dump.find((row) => row.id === "timer")!.config = { apiKey: "sentinel-value-0123456789" };

    const report = await assertDsh(target(), { profiles: ["headless"], run: fakeRun([], { headless: dump }) });
    const text = JSON.stringify(report);

    expect(text).not.toContain("sentinel-value-0123456789");
    expect(text).toContain("[redacted]");
  });

  it("redacts a scalar drift whose path ends in a secret-named key", async () => {
    const dump = committedRows("headless");
    const row = dump.find((candidate) => candidate.id === "agent-default-model")!;
    row.config = { ...row.config, apiKey: "sentinel-value-0123456789" };

    const report = await assertDsh(target(), { profiles: ["headless"], run: fakeRun([], { headless: dump }) });
    const text = JSON.stringify(report);

    expect(text).not.toContain("sentinel-value-0123456789");
    expect(text).toContain("[agent-default-model].config.apiKey");
    expect(text).toContain("[redacted]");
  });

  it("redacts every string under a secret-named array in a snapshot", async () => {
    const dump = committedRows("headless");
    const row = dump.find((candidate) => candidate.id === "agent-default-model")!;
    row.config = { ...row.config, token: ["plain-one", "plain-two"] };

    const report = await assertDsh(target(), { profiles: ["headless"], run: fakeRun([], { headless: dump }) });
    const text = JSON.stringify(report);

    expect(text).not.toContain("plain-one");
    expect(text).not.toContain("plain-two");
    expect(text).toContain("[redacted]");
  });

  it("refuses to approve output whose stdio was force-closed", async () => {
    const home = directory("dsh-run-");
    const executable = join(home, "child.js");
    const pidFile = join(home, "escaped.pid");
    writeFileSync(
      executable,
      `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const descendant = spawn(
  process.execPath,
  ["-e", "setTimeout(() => process.stdout.write(' trailing'), 3000); setTimeout(() => {}, 60000)"],
  { detached: true, stdio: "inherit" },
);
descendant.unref();
writeFileSync(${JSON.stringify(pidFile)}, String(descendant.pid));
process.stdout.write("0.2.3-alpha.3\\n");
`,
    );
    try {
      const error = await rejection(productionRun({ executable, node: process.execPath, dshHome: home })("version", ["--version"]));

      expect(runError(error).code).toBe("BAD_OUTPUT");
      expect(runError(error).message).toContain("output closed before EOF");
    } finally {
      const pid = Number(readFileSync(pidFile, "utf8"));
      process.kill(pid, "SIGKILL");
    }
  });

  it("redacts a child's stderr but keeps the diagnostic", async () => {
    const home = directory("dsh-run-");
    const executable = join(home, "child.js");
    writeFileSync(executable, `process.stderr.write("boom ${sk}"); process.exit(7);`);

    const error = await rejection(productionRun({ executable, node: process.execPath, dshHome: home })("version", ["--version"]));

    expect(runError(error).code).toBe("EXIT_NONZERO");
    expect(runError(error).message).toContain("boom");
    expect(runError(error).message).not.toContain(sk);
  });

  it("redacts through the index re-export", async () => {
    const { assertDsh: fromIndex } = await import("../index.ts");
    const run: RunDsh = async (stage) => (stage === "version" ? `0.2.3-alpha.1 ${token}\n` : "");

    const report = await fromIndex(target(), { profiles: ["headless"], run });

    expect(JSON.stringify(report)).not.toContain(token);
  });
});

interface MatrixCase {
  readonly name: string;
  readonly profiles: readonly ProfileId[];
  readonly dumps?: Partial<Record<ProfileId, unknown>>;
  readonly reported?: string;
  readonly expectedProfiles: readonly { readonly id: ProfileId; readonly ok: boolean }[];
  readonly violations: readonly GuardViolation[];
  readonly stages: readonly ("version" | "dump")[];
}

/**
 * One negative control per fail-closed boundary. Every case states the exact violations and the exact
 * process stages: no case may start a dump after `--version` has already failed, and no case may start
 * a process at all before the target, the generation and the baseline are validated.
 */
const MATRIX: readonly MatrixCase[] = [
  {
    name: "wrong version stops after --version",
    profiles: ["headless"],
    reported: "0.2.2-rc.5",
    expectedProfiles: [],
    violations: [{ kind: "version", expected: DSH_PIN.version, found: "0.2.2-rc.5" }],
    stages: ["version"],
  },
  {
    name: "one headless row drift names its path",
    profiles: ["headless"],
    dumps: { headless: rowDrift("headless", "timer", (row) => (row.disabled = true)) },
    expectedProfiles: [{ id: "headless", ok: false }],
    violations: [{ kind: "snapshot", profile: "headless", path: "[timer].disabled", expected: undefined, found: true }],
    stages: ["version", "dump"],
  },
  {
    name: "one sdk row drift names its path",
    profiles: ["sdk"],
    dumps: { sdk: rowDrift("sdk", "timer", (row) => (row.disabled = true)) },
    expectedProfiles: [{ id: "sdk", ok: false }],
    violations: [{ kind: "snapshot", profile: "sdk", path: "[timer].disabled", expected: undefined, found: true }],
    stages: ["version", "dump"],
  },
  {
    name: "one console row drift names its path",
    profiles: ["console"],
    dumps: { console: rowDrift("console", "authorization", (row) => (row.name = "renamed")) },
    expectedProfiles: [{ id: "console", ok: false }],
    violations: [
      { kind: "snapshot", profile: "console", path: "[authorization].name", expected: "@deepseek-ai/dsh-authorization", found: "renamed" },
    ],
    stages: ["version", "dump"],
  },
  {
    name: "a sixth console row fails the exact-five rule",
    profiles: ["console"],
    dumps: { console: [...committedRows("console"), { id: "sixth-row", name: "@mstar-factory/sixth-row" }] },
    expectedProfiles: [{ id: "console", ok: false }],
    violations: [
      {
        kind: "snapshot",
        profile: "console",
        path: `[${committedRows("console").length}]`,
        expected: undefined,
        found: { id: "sixth-row", name: "@mstar-factory/sixth-row" },
      },
      {
        kind: "boundary",
        profile: "console",
        rule: "console-exact-five",
        row: "sixth-row",
        message: "console row sixth-row is not one of the five",
      },
    ],
    stages: ["version", "dump"],
  },
  {
    name: "a disabled console row fails the exact-five rule",
    profiles: ["console"],
    dumps: { console: rowDrift("console", "credentials", (row) => (row.disabled = true)) },
    expectedProfiles: [{ id: "console", ok: false }],
    violations: [
      { kind: "snapshot", profile: "console", path: "[credentials].disabled", expected: undefined, found: true },
      {
        kind: "boundary",
        profile: "console",
        rule: "console-exact-five",
        row: "credentials",
        message: "console row credentials is disabled",
      },
    ],
    stages: ["version", "dump"],
  },
  {
    name: "a console host other than 127.0.0.1 fails the loopback rule",
    profiles: ["console"],
    dumps: { console: rowDrift("console", "webserver", (row) => (row.config = { ...row.config, host: "0.0.0.0" })) },
    expectedProfiles: [{ id: "console", ok: false }],
    violations: [
      { kind: "snapshot", profile: "console", path: "[webserver].config.host", expected: "127.0.0.1", found: "0.0.0.0" },
      {
        kind: "boundary",
        profile: "console",
        rule: "console-loopback-host",
        row: "webserver",
        message: "webserver host is 0.0.0.0, expected 127.0.0.1",
      },
    ],
    stages: ["version", "dump"],
  },
  {
    name: "an unclassified sdk-only row names the row",
    profiles: ["sdk"],
    dumps: { sdk: [...committedRows("sdk"), { id: "sdk-extra", name: "@mstar-factory/sdk-extra" }] },
    expectedProfiles: [{ id: "sdk", ok: false }],
    violations: [
      {
        kind: "snapshot",
        profile: "sdk",
        path: `[${committedRows("sdk").length}]`,
        expected: undefined,
        found: { id: "sdk-extra", name: "@mstar-factory/sdk-extra" },
      },
      {
        kind: "boundary",
        profile: "sdk",
        rule: "sdk-only-rows-classified",
        row: "sdk-extra",
        message: "sdk-only row sdk-extra is not classified in sdk-closure.json",
      },
    ],
    stages: ["version", "dump"],
  },
];

describe("negative-control matrix", () => {
  it.each(MATRIX)("$name", async (testCase) => {
    const calls: Call[] = [];

    const report = await assertDsh(target(), {
      profiles: testCase.profiles,
      run: fakeRun(calls, testCase.dumps ?? {}, testCase.reported),
    });

    expect(report.ok).toBe(false);
    expect(report.version).toBe(testCase.reported ?? DSH_PIN.version);
    expect(report.profiles).toEqual(testCase.expectedProfiles);
    expect(report.violations).toEqual(testCase.violations);
    expect(calls.map((call) => call.stage)).toEqual(testCase.stages);
  });

  it("refuses a missing executable with zero process calls", async () => {
    const home = directory("dsh-guard-");
    const executable = join(home, "lib", "bin.js");
    const calls: Call[] = [];

    const report = await assertDsh({ executable, node: process.execPath, dshHome: home }, { profiles: ["headless"], run: fakeRun(calls) });

    expect(report.violations).toEqual([
      { kind: "launch", stage: "version", code: "TARGET_INVALID", message: `TARGET_INVALID: executable ${executable} does not exist` },
    ]);
    expect(calls).toEqual([]);
  });

  it("refuses a snapshot pinned to another version with zero process calls", async () => {
    const calls: Call[] = [];
    // A static import cannot be re-mocked per test; this case needs the guard module loaded with a drifted generation.
    vi.resetModules();
    vi.doMock("./snapshot.ts", () => ({
      ...snapshot,
      loadGeneration: () => {
        throw new snapshot.SnapshotGenerationError(
          "SNAPSHOT_PIN_MISMATCH",
          "SNAPSHOT_PIN_MISMATCH: headless.json carries pin 0.2.2-rc.5",
          "0.2.2-rc.5",
        );
      },
    }));
    try {
      const fresh = await import("./guard.ts");
      const report = await fresh.assertDsh(target(), { profiles: ["headless"], run: fakeRun(calls) });

      expect(report.violations).toEqual([{ kind: "snapshot_pin", expected: DSH_PIN.version, found: "0.2.2-rc.5" }]);
      expect(calls).toEqual([]);
    } finally {
      vi.doUnmock("./snapshot.ts");
      vi.resetModules();
    }
  });
});

describe("baselineViolations", () => {
  it("names a required baseline row that is disabled", () => {
    const generation = committedGeneration();
    const headless = flipped(
      (generation.snapshots.headless as { id: string; disabled?: boolean }[]).map((row) => (row.id === "credentials" ? { ...row, disabled: true } : row)),
    );

    const violations = baselineViolations({ ...generation, snapshots: { ...generation.snapshots, headless } }, ["headless"]);

    expect(violations).toEqual([
      { kind: "boundary", profile: "headless", rule: "credential-rows-enabled", row: "credentials", message: expect.stringContaining("BASELINE:") },
    ]);
  });

  it("names a closed baseline row that is enabled", () => {
    const generation = committedGeneration();
    const sdk = flipped(
      (generation.snapshots.sdk as { id: string; disabled?: boolean }[]).map((row) => (row.id === "action-cards" ? { ...row, disabled: false } : row)),
    );

    const violations = baselineViolations({ ...generation, snapshots: { ...generation.snapshots, sdk } }, ["sdk"]);

    expect(violations).toEqual([
      { kind: "boundary", profile: "sdk", rule: "sdk-additions-closed", row: "action-cards", message: expect.stringContaining("BASELINE:") },
    ]);
  });

  it("names a console baseline with a non-loopback host", () => {
    const generation = committedGeneration();
    const console = flipped(
      (generation.snapshots.console as { id: string; config?: Record<string, unknown> }[]).map((row) =>
        row.id === "webserver" ? { ...row, config: { ...row.config, host: "0.0.0.0" } } : row,
      ),
    );

    const violations = baselineViolations({ ...generation, snapshots: { ...generation.snapshots, console } }, ["console"]);

    expect(violations).toEqual([
      { kind: "boundary", profile: "console", rule: "console-loopback-host", row: "webserver", message: expect.stringContaining("BASELINE:") },
    ]);
  });

  it("names a console baseline with a non-zero port", () => {
    const generation = committedGeneration();
    const console = flipped(
      (generation.snapshots.console as { id: string; config?: Record<string, unknown> }[]).map((row) =>
        row.id === "webserver" ? { ...row, config: { ...row.config, port: 8080 } } : row,
      ),
    );

    const violations = baselineViolations({ ...generation, snapshots: { ...generation.snapshots, console } }, ["console"]);

    expect(violations).toEqual([
      { kind: "boundary", profile: "console", rule: "console-loopback-host", row: "webserver", message: expect.stringContaining("expected 0") },
    ]);
  });
});

describe("generationViolation", () => {
  it("maps a snapshot pin mismatch to snapshot_pin", () => {
    const error = new snapshot.SnapshotGenerationError("SNAPSHOT_PIN_MISMATCH", "SNAPSHOT_PIN_MISMATCH: x", "0.2.2-rc.5");

    expect(generationViolation(error)).toEqual({ kind: "snapshot_pin", expected: DSH_PIN.version, found: "0.2.2-rc.5" });
  });

  it("maps every other generation failure to a launch BAD_OUTPUT", () => {
    const error = new snapshot.SnapshotGenerationError("SNAPSHOTS_INCOMPLETE", "SNAPSHOTS_INCOMPLETE: sdk.json");

    expect(generationViolation(error)).toEqual({ kind: "launch", stage: "dump", code: "BAD_OUTPUT", message: "SNAPSHOTS_INCOMPLETE: sdk.json" });
  });
});

describe("production run", () => {
  function script(source: string): DshTarget {
    const home = directory("dsh-run-");
    const executable = join(home, "child.js");
    writeFileSync(executable, source);
    return { executable, node: process.execPath, dshHome: home };
  }

  async function stdoutOf(promise: Promise<string | { readonly stdout: string }>): Promise<string> {
    const result = await promise;
    return typeof result === "string" ? result : result.stdout;
  }

  function alive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  async function awaitDead(pid: number): Promise<boolean> {
    const deadline = Date.now() + 2_000;
    for (;;) {
      if (!alive(pid)) return true;
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  it("gives the child only the allowlisted environment", async () => {
    const target = script("process.stdout.write(JSON.stringify(process.env));");

    const env = JSON.parse(await stdoutOf(productionRun(target)("version", ["--version"]))) as Record<string, string>;

    expect(env["PATH"]).toBe("/usr/bin:/bin");
    expect(env["HOME"]).toBe(target.dshHome);
    expect(env["DSH_HOME"]).toBe(target.dshHome);
    expect(env["DSH_TELEMETRY_DISABLED"]).toBe("1");
    // macOS injects __CF_USER_TEXT_ENCODING at exec; no credential-shaped key may survive.
    expect(Object.keys(env).filter((key) => /KEY|TOKEN|SECRET|PASSWORD/.test(key))).toEqual([]);
  });

  it("kills a child that never exits at the stage timeout", async () => {
    const home = directory("dsh-run-");
    const executable = join(home, "child.js");
    const marker = join(home, "alive.txt");
    writeFileSync(executable, `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "alive"), 300); setInterval(() => {}, 1000);`);

    const error = await rejection(productionRun({ executable, node: process.execPath, dshHome: home }, { version: 100, dump: 100 })("version", ["--version"]));

    expect(error).toBeInstanceOf(DshRunError);
    expect(runError(error).code).toBe("TIMEOUT");
    // Real elapsed time is the subject here: a killed grandchild cannot be driven by fake timers.
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(existsSync(marker)).toBe(false);
  });

  it("leaves no group behind after TIMEOUT", async () => {
    const home = directory("dsh-run-");
    const executable = join(home, "child.js");
    const pidFile = join(home, "pid.txt");
    writeFileSync(executable, `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);

    const error = await rejection(productionRun({ executable, node: process.execPath, dshHome: home }, { version: 100, dump: 100 })("version", ["--version"]));

    expect(runError(error).code).toBe("TIMEOUT");
    expect(await awaitTreeGone(Number(readFileSync(pidFile, "utf8")))).toBe("gone");
  });

  it("reports a reclaimed same-group survivor instead of approving the output", async () => {
    const home = directory("dsh-run-");
    const executable = join(home, "child.js");
    const pidFile = join(home, "sleeper.pid");
    writeFileSync(
      executable,
      `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
sleeper.unref();
writeFileSync(${JSON.stringify(pidFile)}, String(sleeper.pid));
process.stdout.write(${JSON.stringify(DSH_PIN.version)});
`,
    );

    const result = await productionRun({ executable, node: process.execPath, dshHome: home })("version", ["--version"]);
    const sleeperPid = Number(readFileSync(pidFile, "utf8"));

    expect(typeof result).toBe("object");
    if (typeof result === "string") return;
    expect(result.descendants).toBe("alive");
    expect(await awaitDead(sleeperPid)).toBe(true);
  });

  it("cancels the version stage through the public assertDsh input and reaps its tree", async () => {
    const home = directory("dsh-guard-cancel-");
    const ready = join(home, "ready");
    const executable = join(home, "bin.js");
    writeFileSync(executable, `require("node:fs").writeFileSync(${JSON.stringify(ready)}, "1"); setInterval(() => {}, 1000);`);
    const controller = new AbortController();

    const pending = assertDsh(
      { executable, dshHome: home, node: process.execPath },
      { profiles: ["headless"], signal: controller.signal },
    );
    // Observed from the start: an early refusal is never mistaken for a child that has not started.
    const settled = pending.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    let settledEarly = false;
    void settled.then(() => {
      settledEarly = true;
    });
    // A real child is the behavior under test; wait for it to exist before cancelling mid-stage. The
    // bound keeps a launch regression from scheduling timers after the runner gave up on this case.
    let outcome: Awaited<typeof settled> | undefined;
    try {
      const deadline = Date.now() + 2_000;
      while (!existsSync(ready)) {
        if (settledEarly) {
          const early = await settled;
          throw new Error(
            "the guard assertion settled before it launched a cancellable child",
            early.ok ? undefined : { cause: early.error },
          );
        }
        if (Date.now() >= deadline) throw new Error(`the guard launched no child within 2 s (marker ${ready})`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      controller.abort();
    } finally {
      // One cleanup owner for every exit from the readiness block: abort (idempotent) and join
      // before any failure escapes, so nothing outlives a failed case.
      controller.abort();
      outcome = await settled;
    }

    expect(outcome?.ok).toBe(true);
    if (outcome === undefined || !outcome.ok) return;
    expect(outcome.value.ok).toBe(false);
    expect(outcome.value.violations).toEqual([expect.objectContaining({ kind: "launch", stage: "version", code: "CANCELLED" })]);
  });

  it("stops after a cancelled dump and never materializes a later profile", async () => {
    const calls: Call[] = [];
    const materialized: string[] = [];
    // The headless dump observes the cancel; the default profile order would run sdk and console next.
    const run: RunDsh = async (stage, args) => {
      calls.push({ stage, args });
      if (stage === "version") return `${DSH_PIN.version}\n`;
      throw new DshRunError("CANCELLED", "CANCELLED: the headless stage was cancelled", "alive");
    };

    const report = await assertDsh(target(), {
      run,
      materialize: async (home) => {
        materialized.push(home.identity.path);
      },
    });

    expect(report.ok).toBe(false);
    // The cancelled stage keeps its profile and its reclaimed survivor; no later profile ran.
    expect(report.profiles).toEqual([{ id: "headless", ok: false }]);
    expect(report.violations).toEqual([
      { kind: "launch", stage: "dump", code: "CANCELLED", profile: "headless", message: expect.stringContaining("cancelled") },
      { kind: "launch", stage: "dump", code: "DESCENDANTS_ALIVE", profile: "headless", message: expect.stringContaining("alive") },
    ]);
    expect(calls.map((call) => call.stage)).toEqual(["version", "dump"]);
    expect(materialized).toEqual([]);
  });

  it("does not materialize the console profile when the signal aborts before it", async () => {
    const controller = new AbortController();
    const materialized: string[] = [];
    const calls: Call[] = [];
    const run: RunDsh = async (stage, args) => {
      calls.push({ stage, args });
      if (stage === "version") return `${DSH_PIN.version}\n`;
      // The operator cancels between two profiles; the next one must not start a child or a copy.
      controller.abort();
      return JSON.stringify(committedTree("headless"));
    };

    const report = await assertDsh(target(), {
      profiles: ["headless", "console"],
      run,
      signal: controller.signal,
      materialize: async (home) => {
        materialized.push(home.identity.path);
      },
    });

    expect(report.ok).toBe(false);
    expect(report.profiles).toEqual([
      { id: "headless", ok: true },
      { id: "console", ok: false },
    ]);
    expect(report.violations).toEqual([
      { kind: "launch", stage: "dump", code: "CANCELLED", profile: "console", message: expect.stringContaining("before it started") },
    ]);
    expect(calls.map((call) => call.stage)).toEqual(["version", "dump"]);
    expect(materialized).toEqual([]);
  });

  it("retains materializer cleanup and recovery evidence beside the refused profile", async () => {
    const retained = new snapshot.TargetInvalidError("TARGET_INVALID: HOME_BUSY: a foreign lock is present", {
      cleanup: ["/home/.guard-materialize.lock.foreign: retained"],
      recovery: ["/home: the materializer was not confirmed reaped"],
    });
    const run: RunDsh = async (stage) => (stage === "version" ? `${DSH_PIN.version}\n` : JSON.stringify(committedTree("headless")));

    const report = await assertDsh(target(), {
      profiles: ["headless", "console"],
      run,
      materialize: async () => {
        throw retained;
      },
    });

    expect(report.ok).toBe(false);
    // The refusal stays the profile's violation; the retained evidence rides beside it.
    expect(report.violations).toEqual([
      expect.objectContaining({ kind: "launch", stage: "dump", code: "TARGET_INVALID", profile: "console" }),
    ]);
    expect(report.cleanup).toEqual(["/home/.guard-materialize.lock.foreign: retained"]);
    expect(report.recovery).toEqual(["/home: the materializer was not confirmed reaped"]);
  });

  it("keeps the cancelled classification while retaining the materializer's recovery evidence", async () => {
    const controller = new AbortController();
    const retained = new snapshot.TargetInvalidError("TARGET_INVALID: CANCELLED: the console materialization was cancelled", {
      recovery: ["/home: the materializer was not confirmed reaped"],
    });

    const report = await assertDsh(target(), {
      profiles: ["console"],
      signal: controller.signal,
      run: async (stage) => {
        if (stage === "version") return `${DSH_PIN.version}\n`;
        throw new Error("no dump may run after a cancelled materialization");
      },
      materialize: async () => {
        controller.abort();
        throw retained;
      },
    });

    expect(report.ok).toBe(false);
    expect(report.violations).toEqual([expect.objectContaining({ kind: "launch", stage: "dump", code: "CANCELLED", profile: "console" })]);
    expect(report.recovery).toEqual(["/home: the materializer was not confirmed reaped"]);
  });

  it("keeps the materializer's recovery veto through a failed descriptor close", async () => {
    const retained = new snapshot.TargetInvalidError("TARGET_INVALID: CANCELLED: the console materialization was cancelled", {
      recovery: ["/home: the materializer was not confirmed reaped"],
      retainHome: true,
    });
    const report = await assertDsh(target(), {
      profiles: ["console"],
      run: async (stage) => {
        if (stage === "version") return `${DSH_PIN.version}\n`;
        throw new Error("no dump may run after a cancelled materialization");
      },
      // The supported non-EBADF close path: the descriptor refuses to close after the report is made.
      open: (approved) => {
        const handle = snapshot.openHome(approved);
        return {
          ...handle,
          close: () => {
            handle.close();
            throw Object.assign(new Error("EIO: close failed"), { code: "EIO" });
          },
        };
      },
      materialize: async () => {
        throw retained;
      },
    });

    expect(report.ok).toBe(false);
    // The determined report survives: the refusal, the recovery path and the retention veto.
    expect(report.violations).toEqual([
      expect.objectContaining({ kind: "launch", stage: "dump", code: "TARGET_INVALID", profile: "console" }),
      expect.objectContaining({ kind: "launch", stage: "dump", code: "HOME_CLOSE_FAILED" }),
    ]);
    expect(report.recovery).toEqual(["/home: the materializer was not confirmed reaped"]);
    expect(report.retainHome).toBe(true);
    // The close failure is secondary evidence, redacted and named beside the primary outcome.
    expect(report.cleanup).toEqual([expect.stringContaining("held descriptor")]);
  });

  it("reports a descriptor-close failure as a named failure, never a pass", async () => {
    const report = await assertDsh(target(), {
      profiles: ["headless"],
      run: async (stage) => (stage === "version" ? `${DSH_PIN.version}\n` : JSON.stringify(committedTree("headless"))),
      open: (approved) => {
        const handle = snapshot.openHome(approved);
        return {
          ...handle,
          close: () => {
            handle.close();
            throw Object.assign(new Error("EIO: close failed"), { code: "EIO" });
          },
        };
      },
    });

    expect(report.ok).toBe(false);
    expect(report.violations).toEqual([expect.objectContaining({ kind: "launch", stage: "dump", code: "HOME_CLOSE_FAILED" })]);
    expect(report.cleanup).toEqual([expect.stringContaining("held descriptor")]);
    // No retention was reported, so the caller keeps its own disposal authority.
    expect(report.retainHome).toBeUndefined();
  });

  it("refuses an already-aborted stage before it spawns", async () => {
    const marker = join(directory("dsh-run-abort-"), "spawned");
    const target = script(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "1");`);

    const error = await rejection(productionRun(target, { version: 100, dump: 100 }, AbortSignal.abort())("version", ["--version"]));

    expect(runError(error).code).toBe("CANCELLED");
    expect(existsSync(marker)).toBe(false);
  });

  it("reports a nonzero exit with the child's stderr", async () => {
    const error = await rejection(productionRun(script('process.stderr.write("boom"); process.exit(3);'))("version", ["--version"]));

    expect(error).toBeInstanceOf(DshRunError);
    expect(runError(error).code).toBe("EXIT_NONZERO");
    expect(runError(error).message).toContain("boom");
  });

  it("maps a signal death to EXIT_NONZERO, never TIMEOUT", async () => {
    const error = await rejection(productionRun(script('process.kill(process.pid, "SIGSEGV");'))("version", ["--version"]));

    expect(runError(error).code).toBe("EXIT_NONZERO");
    expect(runError(error).message).toContain("SIGSEGV");
  });

  it("refuses output beyond the 64 MiB bound", async () => {
    const error = await rejection(
      productionRun(script('process.stdout.write("x".repeat(70 * 1024 * 1024));'), { version: 30_000, dump: 30_000 })("version", ["--version"]),
    );

    expect(runError(error).code).toBe("BAD_OUTPUT");
    expect(runError(error).message).toContain("64 MiB");
  });

  it("bounds non-ASCII output by the bytes it wrote, not its UTF-16 length", async () => {
    // 33 Mi characters is under the bound read as text; the same output is 66 MiB on the wire.
    const error = await rejection(
      productionRun(script('process.stdout.write("é".repeat(33 * 1024 * 1024));'), { version: 30_000, dump: 30_000 })("version", ["--version"]),
    );

    expect(runError(error).code).toBe("BAD_OUTPUT");
    expect(runError(error).message).toContain("64 MiB");
  });

  it("decodes a character split across two chunks once", async () => {
    // The chunk boundary is a real pipe write from another process: fake timers cannot split it.
    const target = script(`
const tick = Buffer.from("✓");
process.stdout.write(tick.subarray(0, 1));
setTimeout(() => process.stdout.write(tick.subarray(1)), 50);
`);

    expect(await stdoutOf(productionRun(target)("version", ["--version"]))).toBe("✓");
  });

  it("reaps a descendant that outlives its leader", async () => {
    const home = directory("dsh-run-");
    const executable = join(home, "child.js");
    const pidFile = join(home, "descendant.pid");
    writeFileSync(
      executable,
      `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const descendant = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
descendant.unref();
writeFileSync(${JSON.stringify(pidFile)}, String(descendant.pid));
process.stdout.write("ok\\n");
`,
    );

    const output = await stdoutOf(productionRun({ executable, node: process.execPath, dshHome: home })("version", ["--version"]));

    expect(output).toBe("ok\n");
    expect(await awaitDead(Number(readFileSync(pidFile, "utf8")))).toBe(true);
  });

  it("cannot see a descendant that leaves the group (documented residual)", async () => {
    const home = directory("dsh-run-");
    const executable = join(home, "child.js");
    const pidFile = join(home, "descendant.pid");
    const readyFile = join(home, "descendant.ready");
    writeFileSync(
      executable,
      `
const { spawn } = require("node:child_process");
const { existsSync, writeFileSync } = require("node:fs");
const descendant = spawn(
  process.execPath,
  ["-e", "require('node:fs').writeFileSync(process.argv[1], '1'); setTimeout(() => {}, 60000)", ${JSON.stringify(readyFile)}],
  { detached: true, stdio: "ignore" },
);
descendant.unref();
const sleeper = new Int32Array(new SharedArrayBuffer(4));
while (!existsSync(${JSON.stringify(readyFile)})) Atomics.wait(sleeper, 0, 0, 5);
writeFileSync(${JSON.stringify(pidFile)}, String(descendant.pid));
process.stdout.write("ok\\n");
`,
    );

    await stdoutOf(productionRun({ executable, node: process.execPath, dshHome: home })("version", ["--version"]));

    const pid = Number(readFileSync(pidFile, "utf8"));
    // The group boundary cannot reach a process that made its own session; the README states this limit.
    expect(alive(pid)).toBe(true);
    process.kill(pid, "SIGKILL");
    expect(await awaitDead(pid)).toBe(true);
  });

  it("reports a missing interpreter as EXECUTABLE_MISSING", async () => {
    const target = script("");

    const error = await rejection(productionRun({ ...target, node: join(target.dshHome, "missing-node") })("version", ["--version"]));

    expect(runError(error).code).toBe("EXECUTABLE_MISSING");
  });
});

describe("snapshots lock", () => {
  it("reports a pre-existing snapshots lock without starting a process", async () => {
    const lock = snapshot.snapshotsLockPath(join(MODULE_DIR, "snapshots"));
    mkdirSync(dirname(lock), { recursive: true });
    // Exclusive creation: the suite never overwrites or later unlinks an existing holder's lock.
    writeFileSync(lock, `${JSON.stringify({ purpose: "publish", pid: process.pid, owner: "foreign" })}\n`, { flag: "wx" });
    const calls: Call[] = [];

    const report = await assertDsh(target(), { profiles: ["headless"], run: fakeRun(calls) });

    expect(report.violations).toEqual([
      { kind: "launch", stage: "dump", code: "BAD_OUTPUT", message: expect.stringContaining(`SNAPSHOTS_LOCKED: ${lock}`) },
    ]);
    expect(calls).toEqual([]);
    // The foreign lock survives; the isolated lock root is removed in afterAll, after this assertion.
    expect(existsSync(lock)).toBe(true);
  });
});


interface MaterializerRun {
  readonly child: ChildProcess;
  /** Settles once the child is gone and reaped: `close`, not `exit`. */
  readonly closed: Promise<number | null>;
  stderr(): string;
}

/** Spawns the materializer against `approved`, with the test-only rendezvous armed. */
function startMaterializer(approved: snapshot.HomeIdentity, hook: string): MaterializerRun {
  const child = spawn(
    process.execPath,
    [
      join(MODULE_DIR, "materialize-console.mjs"),
      join(MODULE_DIR, "profiles"),
      DSH_PIN.version,
      String(approved.dev),
      String(approved.ino),
      approved.path,
    ],
    { cwd: approved.path, env: { NODE_ENV: "test", MSTAR_MATERIALIZE_HOOK: hook, MSTAR_MATERIALIZE_OWNER: randomUUID() }, stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const run: MaterializerRun = {
    child,
    closed: new Promise<number | null>((resolve) => {
      child.once("close", (code) => resolve(code));
      child.once("error", () => resolve(null));
    }),
    stderr: () => stderr,
  };
  // Registered before anything is awaited, so the runner hook can stop it even when the body times out.
  materializers.add(run);
  child.once("close", () => materializers.delete(run));
  return run;
}

/**
 * Idempotent teardown shared by the body `finally` and the runner hook: a live child is killed and
 * awaited, so nothing it owns can run after the suite removes its directories. A paused child is
 * killed rather than released, because releasing it would let it copy into a home already gone.
 */
async function stopMaterializer(run: MaterializerRun): Promise<void> {
  if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill("SIGKILL");
  await run.closed;
}

/** Polls for a file another process writes; only a real clock crosses the process boundary. */
async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function alive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("console materializer", () => {
  it(
    "keeps the copy on the held inode when the approved path is replaced mid-copy",
    async () => {
      const home = directory("dsh-guard-");
      const hook = directory("dsh-hook-");
      const moved = join(directory("dsh-moved-"), "home");
      const run = startMaterializer(snapshot.homeIdentity(home), hook);
      try {
        // The child has bound the approved directory and taken its lock; move that directory aside
        // and install an empty replacement at the approved pathname before the fixture copy begins.
        await waitForFile(join(hook, "bound"));
        renameSync(home, moved);
        mkdirSync(home);
        writeFileSync(join(hook, "bound.resume"), "");

        expect(await run.closed).not.toBe(0);
        expect(run.stderr().split("\n")[0]).toContain("HOME_CHANGED");
        // The copy followed the held inode; the replacement name never received a write.
        expect(existsSync(join(moved, "profiles", "factory-console", "package.json"))).toBe(true);
        expect(readdirSync(home)).toEqual([]);
        // The refused run released its own lock on the way out.
        expect(existsSync(join(moved, ".guard-materialize.lock"))).toBe(false);
      } finally {
        await stopMaterializer(run);
      }
    },
    // Longer than the child's 10 s rendezvous deadline plus shutdown, so a stuck hook is reported
    // as the child's refusal, never as a bare test timeout.
    20_000,
  );

  it(
    "kills and awaits a paused child when the test body fails",
    async () => {
      const home = directory("dsh-guard-");
      const hook = directory("dsh-hook-");
      const run = startMaterializer(snapshot.homeIdentity(home), hook);
      let failure: Error | undefined;
      try {
        await waitForFile(join(hook, "bound"));
        throw new Error("body failed before the copy");
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
      } finally {
        await stopMaterializer(run);
      }

      expect(failure?.message).toBe("body failed before the copy");
      // The child is gone before this test returns, so nothing can write after the suite removes
      // its directories.
      expect(run.child.exitCode !== null || run.child.signalCode !== null).toBe(true);
      expect(alive(run.child.pid)).toBe(false);
      expect(existsSync(join(home, "profiles"))).toBe(false);
    },
    20_000,
  );

  it(
    "leaves a paused child for the runner hook to kill and await",
    async () => {
      const home = directory("dsh-guard-");
      const hook = directory("dsh-hook-");
      const run = startMaterializer(snapshot.homeIdentity(home), hook);
      // No release and no body teardown: this child is the runner hook's responsibility, as it would
      // be for a body the runner times out.
      await waitForFile(join(hook, "bound"));
      expect(alive(run.child.pid)).toBe(true);
      afterTeardown.push(() => {
        // Runs after the hook stopped the child and before it removes the home, so an absent
        // `profiles` is evidence the child wrote nothing after its bind, not a deleted directory.
        expect(alive(run.child.pid)).toBe(false);
        expect(run.child.exitCode !== null || run.child.signalCode !== null).toBe(true);
        expect(existsSync(home)).toBe(true);
        expect(existsSync(join(home, "profiles"))).toBe(false);
      });
    },
    20_000,
  );
});

describe("guardedEnv", () => {
  it("adds only the trusted factory context from the resolved value, never the Hub environment", () => {
    const previousId = process.env["MSTAR_FACTORY_ID"];
    const previousDir = process.env["MSTAR_FACTORY_DIR"];
    process.env["MSTAR_FACTORY_ID"] = "forged";
    process.env["MSTAR_FACTORY_DIR"] = "/forged";
    try {
      const env = guardedEnv("/home", { factoryId: factoryId("factory-1"), factoryDir: "/state/factories/factory-1" });

      expect(env["MSTAR_FACTORY_ID"]).toBe("factory-1");
      expect(env["MSTAR_FACTORY_DIR"]).toBe("/state/factories/factory-1");
      expect(env["HOME"]).toBe("/home");
    } finally {
      if (previousId === undefined) delete process.env["MSTAR_FACTORY_ID"];
      else process.env["MSTAR_FACTORY_ID"] = previousId;
      if (previousDir === undefined) delete process.env["MSTAR_FACTORY_DIR"];
      else process.env["MSTAR_FACTORY_DIR"] = previousDir;
    }
  });

  it("adds no factory keys when no context is supplied", () => {
    const env = guardedEnv("/home");

    expect(env["MSTAR_FACTORY_ID"]).toBeUndefined();
    expect(env["MSTAR_FACTORY_DIR"]).toBeUndefined();
  });

  it("passes the three trusted carrier env values and never the operator id", () => {
    const env = guardedEnv("/home", undefined, {
      mcpEntry: "/hub/factory-mcp/server.ts",
      pluginEntry: "/hub/dsh/profiles/factory-carrier-plugin.ts",
      mcpClientEntry: "/managed/runtime/node_modules/@deepseek-ai/dsh-mcp-client/lib/index.js",
      readyDir: "/state/factories/factory-1/runtime/abc",
    });

    expect(env["MSTAR_FACTORY_MCP_ENTRY"]).toBe("/hub/factory-mcp/server.ts");
    // The plugin entry is the profile row's name, not a child env var: nothing reads it here.
    expect(env["MSTAR_FACTORY_DSH_PLUGIN_ENTRY"]).toBeUndefined();
    expect(env["MSTAR_FACTORY_DSH_MCP_CLIENT_ENTRY"]).toBe(
      "/managed/runtime/node_modules/@deepseek-ai/dsh-mcp-client/lib/index.js",
    );
    expect(env["MSTAR_FACTORY_READY_DIR"]).toBe("/state/factories/factory-1/runtime/abc");
    expect(env["MSTAR_OPERATOR_ID"]).toBeUndefined();
    expect(Object.keys(env).filter((key) => key.startsWith("MSTAR_FACTORY_")).sort()).toEqual([
      "MSTAR_FACTORY_DSH_MCP_CLIENT_ENTRY",
      "MSTAR_FACTORY_MCP_ENTRY",
      "MSTAR_FACTORY_READY_DIR",
    ]);
  });
});
