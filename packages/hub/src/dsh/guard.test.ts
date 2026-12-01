import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DshRunError, assertDsh, generationViolation, productionRun } from "./guard.ts";
import { DSH_PIN, PROFILE_IDS, type DshTarget, type ProfileId, type RunDsh } from "./pin.ts";
import { SnapshotGenerationError, loadGeneration } from "./snapshot.ts";

const created: string[] = [];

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

function committedTree(profile: ProfileId): unknown {
  return (JSON.parse(readFileSync(new URL(`./snapshots/${profile}.json`, import.meta.url), "utf8")) as { config: unknown }).config;
}

function committedRows(profile: ProfileId): { id: string; disabled?: boolean }[] {
  // The committed snapshot's row shape is the contract asserted by contract.test.ts.
  const config = committedTree(profile) as { id: string; disabled?: boolean }[];
  return structuredClone(config);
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

function thrown(call: () => unknown): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to throw");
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
  it("runs only --version when the executable reports another version", async () => {
    const calls: Call[] = [];

    const report = await assertDsh(target(), { profiles: ["headless"], run: fakeRun(calls, {}, "0.2.2-rc.5") });

    expect(report.ok).toBe(false);
    expect(report.version).toBe("0.2.2-rc.5");
    expect(report.violations).toEqual([{ kind: "version", expected: DSH_PIN.version, found: "0.2.2-rc.5" }]);
    expect(calls.map((call) => call.stage)).toEqual(["version"]);
  });

  it("reports a flipped row as a snapshot violation naming the path", async () => {
    const dump = committedRows("headless");
    dump.find((row) => row.id === "timer")!.disabled = true;
    const calls: Call[] = [];

    const report = await assertDsh(target(), { profiles: ["headless"], run: fakeRun(calls, { headless: dump }) });

    expect(report.ok).toBe(false);
    expect(report.violations).toEqual([{ kind: "snapshot", profile: "headless", path: "[timer].disabled", expected: undefined, found: true }]);
    expect(report.profiles).toEqual([{ id: "headless", ok: false }]);
    expect(calls.map((call) => call.stage)).toEqual(["version", "dump"]);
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

    expect(report.violations[0]).toMatchObject({ kind: "launch", code: "EXECUTABLE_MISSING", message: expect.stringContaining("TARGET_INVALID") });
    expect(calls).toEqual([]);
  });

  it("materializes the console profile into the isolated home and passes it", async () => {
    const home = directory("dsh-guard-");

    const report = await assertDsh(target({}, home), { profiles: ["console"], run: fakeRun([]) });

    expect(report.ok).toBe(true);
    expect(report.profiles).toEqual([{ id: "console", ok: true }]);
    expect(existsSync(join(home, "profiles", "factory-console", "package.json"))).toBe(true);
  });
});

describe("loadGeneration", () => {
  function generation(pin: string): string {
    const base = directory("dsh-generation-");
    const dir = join(base, "snapshots");
    mkdirSync(dir);
    for (const profile of PROFILE_IDS) {
      writeFileSync(join(dir, `${profile}.json`), JSON.stringify({ $snapshot: { pin, profile }, config: [] }));
    }
    writeFileSync(join(dir, "sdk-closure.json"), JSON.stringify({ pin, rows: [] }));
    return base;
  }

  it("loads the committed generation", () => {
    const loaded = loadGeneration();

    expect(Object.keys(loaded.snapshots).sort()).toEqual(["console", "headless", "sdk"]);
    expect(Object.hasOwn(loaded.closure, "sdk-jsonrpc-server")).toBe(true);
  });

  it("fails closed when a file is missing", () => {
    const base = generation(DSH_PIN.version);
    rmSync(join(base, "snapshots", "sdk.json"));

    const error = thrown(() => loadGeneration({ base }));

    expect(error).toBeInstanceOf(SnapshotGenerationError);
    expect(generationViolation(error)).toEqual({ kind: "launch", stage: "dump", code: "BAD_OUTPUT", message: "SNAPSHOTS_INCOMPLETE: sdk.json" });
  });

  it("ignores the staging and backup scratch directories", () => {
    const base = generation(DSH_PIN.version);
    mkdirSync(join(base, "snapshots.staging"));
    mkdirSync(join(base, "snapshots.backup"));
    writeFileSync(join(base, "snapshots.staging", "headless.json"), JSON.stringify({ $snapshot: { pin: "9.9.9" }, config: [] }));
    writeFileSync(join(base, "snapshots.backup", "headless.json"), JSON.stringify({ $snapshot: { pin: "9.9.9" }, config: [] }));

    expect(loadGeneration({ base }).snapshots.headless).toEqual([]);
  });

  it("reports a drifted snapshot pin instead of comparing", () => {
    const error = thrown(() => loadGeneration({ base: generation("0.2.2-rc.5") }));

    expect(generationViolation(error)).toEqual({ kind: "snapshot_pin", expected: DSH_PIN.version, found: "0.2.2-rc.5" });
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
