import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DshRunError, assertDsh, baselineViolations, generationViolation, productionRun, type GuardViolation } from "./guard.ts";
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

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function target(overrides: Partial<DshTarget> = {}, home = directory("dsh-guard-")): DshTarget {
  const executable = join(home, "lib", "bin.js");
  mkdirSync(join(home, "lib"), { recursive: true });
  writeFileSync(executable, "");
  return { executable, dshHome: home, ...overrides };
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

async function withFakeHome(fakeHome: string, body: () => Promise<void>): Promise<void> {
  const previous = process.env["HOME"];
  process.env["HOME"] = fakeHome;
  try {
    await body();
  } finally {
    if (previous === undefined) delete process.env["HOME"];
    else process.env["HOME"] = previous;
  }
}

describe("assertDsh", () => {
  it("accepts only the complete exact version output", async () => {
    const calls: Call[] = [];

    const report = await assertDsh(target(), { profiles: ["headless"], run: fakeRun(calls) });

    expect(report.version).toBe(DSH_PIN.version);
    expect(report.ok).toBe(true);
  });

  it.each(["0.2.3-alpha.3-evil", "dsh 0.2.3-alpha.3", "v0.2.3-alpha.3"])("rejects %s as not the exact pin", async (reported) => {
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

  it("refuses a relative target path without starting a process", async () => {
    const calls: Call[] = [];

    const report = await assertDsh(target({ executable: "lib/bin.js" }), { run: fakeRun(calls) });

    expect(report.violations).toEqual([
      { kind: "launch", stage: "version", code: "EXECUTABLE_MISSING", message: expect.stringContaining("TARGET_INVALID") },
    ]);
    expect(calls).toEqual([]);
  });

  it("refuses the real home as the dsh home without starting a process", async () => {
    const calls: Call[] = [];

    const report = await assertDsh(target({ dshHome: homedir() }), { run: fakeRun(calls) });

    expect(report.violations[0]).toMatchObject({
      kind: "launch",
      code: "EXECUTABLE_MISSING",
      message: expect.stringContaining("FORBIDDEN_DSH_HOME"),
    });
    expect(calls).toEqual([]);
  });

  it("refuses directories under the real home without starting a process or materializing", async () => {
    const fakeHome = directory("dsh-fake-home-");
    const nested = join(fakeHome, ".dsh", "profiles", "x");
    const elsewhere = join(fakeHome, "workspace");
    mkdirSync(nested, { recursive: true });
    mkdirSync(elsewhere, { recursive: true });
    const calls: Call[] = [];

    await withFakeHome(fakeHome, async () => {
      for (const dshHome of [nested, elsewhere]) {
        const report = await assertDsh(target({ dshHome }), { run: fakeRun(calls) });
        expect(report.violations[0]).toMatchObject({ kind: "launch", code: "EXECUTABLE_MISSING", message: expect.stringContaining("FORBIDDEN_DSH_HOME") });
        expect(existsSync(join(dshHome, "profiles"))).toBe(false);
      }
    });

    expect(calls).toEqual([]);
  });

  it("refuses a descendant of a symlinked canonical ~/.dsh without starting a process", async () => {
    const external = join(directory("dsh-external-"), "dsh");
    const nested = join(external, "profiles", "x");
    mkdirSync(nested, { recursive: true });
    const fakeHome = directory("dsh-fake-home-");
    symlinkSync(external, join(fakeHome, ".dsh"));
    const alias = join(directory("dsh-alias-"), "nested");
    symlinkSync(nested, alias);
    const calls: Call[] = [];

    await withFakeHome(fakeHome, async () => {
      for (const dshHome of [nested, alias]) {
        const report = await assertDsh(target({ dshHome }), { run: fakeRun(calls) });
        expect(report.violations[0]).toMatchObject({ kind: "launch", code: "EXECUTABLE_MISSING", message: expect.stringContaining("FORBIDDEN_DSH_HOME") });
        expect(existsSync(join(dshHome, "profiles"))).toBe(false);
      }
    });

    expect(calls).toEqual([]);
  });

  it("refuses a symlink alias of the real home without starting a process", async () => {
    const alias = join(directory("dsh-alias-"), "home");
    symlinkSync(homedir(), alias);
    const calls: Call[] = [];

    const report = await assertDsh(target({ dshHome: alias }), { run: fakeRun(calls) });

    expect(report.violations[0]).toMatchObject({
      kind: "launch",
      code: "EXECUTABLE_MISSING",
      message: expect.stringContaining("FORBIDDEN_DSH_HOME"),
    });
    expect(calls).toEqual([]);
  });

  it("fails closed when the real home cannot be canonicalized", async () => {
    const missing = join(directory("dsh-missing-home-"), "missing");
    const calls: Call[] = [];

    await withFakeHome(missing, async () => {
      const report = await assertDsh(target(), { run: fakeRun(calls) });
      expect(report.violations[0]).toMatchObject({
        kind: "launch",
        code: "EXECUTABLE_MISSING",
        message: expect.stringContaining("cannot canonicalize"),
      });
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

    const report = await assertDsh({ executable, dshHome: home }, { profiles: ["headless"], run: fakeRun(calls) });

    expect(report.violations).toEqual([
      { kind: "launch", stage: "version", code: "EXECUTABLE_MISSING", message: `TARGET_INVALID: executable ${executable} does not exist` },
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

  it("gives the child only the allowlisted environment", async () => {
    const target = script("process.stdout.write(JSON.stringify(process.env));");

    const env = JSON.parse(await productionRun(target)("version", ["--version"])) as Record<string, string>;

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

  it("reports a nonzero exit with the child's stderr", async () => {
    const error = await rejection(productionRun(script('process.stderr.write("boom"); process.exit(3);'))("version", ["--version"]));

    expect(error).toBeInstanceOf(DshRunError);
    expect(runError(error).code).toBe("EXIT_NONZERO");
    expect(runError(error).message).toContain("boom");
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
