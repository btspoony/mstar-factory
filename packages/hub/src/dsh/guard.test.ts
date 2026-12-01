import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DshRunError, assertDsh, generationViolation, productionRun } from "./guard.ts";
import { DSH_PIN, PROFILE_IDS, type DshTarget, type ProfileId, type RunDsh } from "./pin.ts";
import { loadGeneration } from "./snapshot.ts";

const FOREMAN_IDS = [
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
const CONSOLE_IDS = ["credentials", "authorization", "webserver", "deepseek-account", "factory-console-signin"];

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
  it("runs only --version when the executable reports another version", async () => {
    const calls: Call[] = [];

    const report = await assertDsh(target(), { profiles: ["headless"], run: fakeRun(calls, {}, "0.2.2-rc.5") });

    expect(report.ok).toBe(false);
    expect(report.version).toBe("0.2.2-rc.5");
    expect(report.violations).toEqual([{ kind: "version", expected: DSH_PIN.version, found: "0.2.2-rc.5" }]);
    expect(calls.map((call) => call.stage)).toEqual(["version"]);
  });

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

    expect(report.violations[0]).toMatchObject({ kind: "launch", code: "EXECUTABLE_MISSING", message: expect.stringContaining("TARGET_INVALID") });
    expect(calls).toEqual([]);
  });

  it("refuses a directory under the real home without starting a process", async () => {
    const fakeHome = directory("dsh-fake-home-");
    const nested = join(fakeHome, ".dsh", "nested");
    const elsewhere = join(fakeHome, "workspace");
    mkdirSync(nested, { recursive: true });
    mkdirSync(elsewhere, { recursive: true });
    const calls: Call[] = [];

    await withFakeHome(fakeHome, async () => {
      for (const dshHome of [nested, elsewhere]) {
        const report = await assertDsh(target({ dshHome }), { run: fakeRun(calls) });
        expect(report.violations[0]).toMatchObject({ kind: "launch", code: "EXECUTABLE_MISSING", message: expect.stringContaining("TARGET_INVALID") });
      }
    });

    expect(calls).toEqual([]);
  });

  it("refuses a symlink alias of the real home without starting a process", async () => {
    const alias = join(directory("dsh-alias-"), "home");
    symlinkSync(homedir(), alias);
    const calls: Call[] = [];

    const report = await assertDsh(target({ dshHome: alias }), { run: fakeRun(calls) });

    expect(report.violations[0]).toMatchObject({ kind: "launch", code: "EXECUTABLE_MISSING", message: expect.stringContaining("TARGET_INVALID") });
    expect(calls).toEqual([]);
  });

  it("refuses a symlink alias of ~/.dsh without starting a process", async () => {
    const fakeHome = directory("dsh-fake-home-");
    mkdirSync(join(fakeHome, ".dsh"));
    const alias = join(directory("dsh-alias-"), "dsh");
    symlinkSync(join(fakeHome, ".dsh"), alias);
    const calls: Call[] = [];

    await withFakeHome(fakeHome, async () => {
      const report = await assertDsh(target({ dshHome: alias }), { run: fakeRun(calls) });
      expect(report.violations[0]).toMatchObject({ kind: "launch", code: "EXECUTABLE_MISSING", message: expect.stringContaining("TARGET_INVALID") });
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
});

describe("loadGeneration", () => {
  interface GenerationOptions {
    readonly pin?: string;
    readonly profiles?: Partial<Record<ProfileId, string>>;
    readonly configs?: Partial<Record<ProfileId, unknown>>;
    readonly closure?: unknown;
  }

  function generation(options: GenerationOptions = {}): string {
    const base = directory("dsh-generation-");
    const dir = join(base, "snapshots");
    mkdirSync(dir);
    const pin = options.pin ?? DSH_PIN.version;
    const configs: Record<ProfileId, unknown> = {
      headless: FOREMAN_IDS.map((id) => ({ id })),
      sdk: [...FOREMAN_IDS.map((id) => ({ id })), { id: "sdk-app-startup" }],
      console: CONSOLE_IDS.map((id) => ({ id })),
      ...options.configs,
    };
    for (const profile of PROFILE_IDS) {
      const header = options.profiles?.[profile] ?? profile;
      writeFileSync(join(dir, `${profile}.json`), JSON.stringify({ $snapshot: { pin, profile: header }, config: configs[profile] }));
    }
    writeFileSync(
      join(dir, "sdk-closure.json"),
      JSON.stringify(options.closure ?? { pin, rows: [{ id: "sdk-app-startup", disposition: "required-enabled", source: "A-11" }] }),
    );
    return base;
  }

  function invalidMessage(base: string): unknown {
    return generationViolation(thrown(() => loadGeneration({ base })));
  }

  it("loads the committed generation", () => {
    const loaded = loadGeneration();

    expect(Object.keys(loaded.snapshots).sort()).toEqual(["console", "headless", "sdk"]);
    expect(Object.hasOwn(loaded.closure, "sdk-jsonrpc-server")).toBe(true);
  });

  it("fails closed when a file is missing", () => {
    const base = generation();
    rmSync(join(base, "snapshots", "sdk.json"));

    expect(invalidMessage(base)).toEqual({ kind: "launch", stage: "dump", code: "BAD_OUTPUT", message: "SNAPSHOTS_INCOMPLETE: sdk.json" });
  });

  it("ignores the staging and backup scratch directories", () => {
    const base = generation();
    mkdirSync(join(base, "snapshots.staging"));
    mkdirSync(join(base, "snapshots.backup"));
    writeFileSync(join(base, "snapshots.staging", "headless.json"), JSON.stringify({ $snapshot: { pin: "9.9.9" }, config: [] }));
    writeFileSync(join(base, "snapshots.backup", "headless.json"), JSON.stringify({ $snapshot: { pin: "9.9.9" }, config: [] }));

    expect(loadGeneration({ base }).snapshots.headless).toEqual(FOREMAN_IDS.map((id) => ({ id })));
  });

  it("fails closed when the snapshots directory is replaced during the read", () => {
    const base = generation();
    const replacement = generation();
    let swapped = false;

    const error = thrown(() =>
      loadGeneration(
        { base },
        {
          readFile: (path) => {
            const text = readFileSync(path, "utf8");
            if (!swapped) {
              swapped = true;
              rmSync(join(base, "snapshots"), { recursive: true, force: true });
              renameSync(join(replacement, "snapshots"), join(base, "snapshots"));
            }
            return text;
          },
        },
      ),
    );

    expect(generationViolation(error)).toEqual({
      kind: "launch",
      stage: "dump",
      code: "BAD_OUTPUT",
      message: "SNAPSHOTS_CHANGED: snapshots/ was replaced while it was being read",
    });
  });

  it("fails closed when a generation file is replaced during the read", () => {
    const base = generation();
    let swapped = false;

    const error = thrown(() =>
      loadGeneration(
        { base },
        {
          readFile: (path) => {
            const text = readFileSync(path, "utf8");
            if (!swapped) {
              swapped = true;
              const next = join(base, "headless.next.json");
              writeFileSync(next, JSON.stringify({ $snapshot: { pin: DSH_PIN.version, profile: "headless" }, config: [...FOREMAN_IDS].reverse().map((id) => ({ id })) }));
              renameSync(next, join(base, "snapshots", "headless.json"));
            }
            return text;
          },
        },
      ),
    );

    expect(generationViolation(error)).toMatchObject({ kind: "launch", code: "BAD_OUTPUT", message: expect.stringContaining("SNAPSHOTS_CHANGED") });
  });

  it("reports a drifted snapshot pin instead of comparing", () => {
    expect(invalidMessage(generation({ pin: "0.2.2-rc.5" }))).toEqual({ kind: "snapshot_pin", expected: DSH_PIN.version, found: "0.2.2-rc.5" });
  });

  it("rejects an empty profile array", () => {
    expect(invalidMessage(generation({ configs: { headless: [] } }))).toEqual({
      kind: "launch",
      stage: "dump",
      code: "BAD_OUTPUT",
      message: "SNAPSHOTS_INVALID: headless.json carries no rows",
    });
  });

  it("rejects a row without an id", () => {
    expect(invalidMessage(generation({ configs: { headless: [...FOREMAN_IDS.map((id) => ({ id })), {}] } }))).toEqual({
      kind: "launch",
      stage: "dump",
      code: "BAD_OUTPUT",
      message: "SNAPSHOTS_INVALID: headless.json carries a row without an id",
    });
  });

  it("rejects a duplicate row id", () => {
    expect(invalidMessage(generation({ configs: { headless: [...FOREMAN_IDS.map((id) => ({ id })), { id: "credentials" }] } }))).toEqual({
      kind: "launch",
      stage: "dump",
      code: "BAD_OUTPUT",
      message: "SNAPSHOTS_INVALID: headless.json repeats row credentials",
    });
  });

  it("rejects a profile missing a required row", () => {
    const headless = FOREMAN_IDS.filter((id) => id !== "tool-bash").map((id) => ({ id }));

    expect(invalidMessage(generation({ configs: { headless } }))).toEqual({
      kind: "launch",
      stage: "dump",
      code: "BAD_OUTPUT",
      message: "SNAPSHOTS_INVALID: headless.json does not carry tool-bash",
    });
  });

  it("rejects a console profile outside the five rows", () => {
    expect(invalidMessage(generation({ configs: { console: [...CONSOLE_IDS.map((id) => ({ id })), { id: "timer" }] } }))).toEqual({
      kind: "launch",
      stage: "dump",
      code: "BAD_OUTPUT",
      message: "SNAPSHOTS_INVALID: console.json carries timer outside the console composition",
    });
  });

  it("rejects a snapshot whose profile header names another profile", () => {
    expect(invalidMessage(generation({ profiles: { headless: "sdk" } }))).toEqual({
      kind: "launch",
      stage: "dump",
      code: "BAD_OUTPUT",
      message: "SNAPSHOTS_INVALID: headless.json carries profile sdk, expected headless",
    });
  });

  it("rejects an empty closure table", () => {
    expect(invalidMessage(generation({ closure: { pin: DSH_PIN.version, rows: [] } }))).toMatchObject({
      kind: "launch",
      code: "BAD_OUTPUT",
      message: "SNAPSHOTS_INVALID: sdk-closure.json carries no rows",
    });
  });

  it("rejects a duplicate closure id", () => {
    const closure = {
      pin: DSH_PIN.version,
      rows: [
        { id: "sdk-app-startup", disposition: "required-enabled", source: "A-11" },
        { id: "sdk-app-startup", disposition: "closed", source: "A-11" },
      ],
    };

    expect(invalidMessage(generation({ closure }))).toMatchObject({
      kind: "launch",
      code: "BAD_OUTPUT",
      message: "SNAPSHOTS_INVALID: sdk-closure.json classifies sdk-app-startup twice",
    });
  });

  it("rejects a closure table that is not exactly the sdk-only row set", () => {
    const closure = { pin: DSH_PIN.version, rows: [{ id: "other", disposition: "closed", source: "A-11" }] };

    expect(invalidMessage(generation({ closure }))).toMatchObject({
      kind: "launch",
      code: "BAD_OUTPUT",
      message: expect.stringContaining("missing: sdk-app-startup; extra: other"),
    });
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
