import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { guardedEnv } from "./guard.ts";
import { openManagedHome, resolveManagedHome, type ManagedHome } from "./managed-home.ts";
import { treeState, type Collected, type TreeChild } from "./process.ts";
import type * as ProcessTree from "./process.ts";
import { createRunner, type DshRunner } from "./runner.ts";

const RUNTIME_PATH = "runtime/node_modules/@deepseek-ai/dsh/lib/bin.js";

let base: string;
let home: ManagedHome;
let executable: string;
let runner: DshRunner;

function writeBin(source: string): void {
  mkdirSync(dirname(executable), { recursive: true });
  writeFileSync(executable, source);
}

/** The fake runtime's pid, printed once at startup and recovered from the collected stderr. */
function pidOf(outcome: { readonly stderr: string }): number {
  return Number(outcome.stderr.trim().split("\n")[0]);
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "dsh-runner-"));
  const stateDir = join(base, "state");
  mkdirSync(stateDir);
  const resolved = resolveManagedHome(join(base, "home"), stateDir);
  if (!resolved.ok) throw new Error(resolved.message);
  home = openManagedHome(resolved);
  executable = join(home.identity.path, RUNTIME_PATH);
  runner = createRunner({ home, executable });
});

afterEach(() => {
  home.close();
  rmSync(base, { recursive: true, force: true });
});

describe("createRunner", () => {
  it("runs with the allowlisted environment and delivers stdin in full", async () => {
    writeBin(`
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  process.stdout.write(JSON.stringify({ env: process.env, stdin: input }));
  process.stderr.write("diagnostics");
});
`);
    process.env["OPENAI_API_KEY"] = "sk-planted-provider-key-000000";
    try {
      const stdin = "input ".repeat(40_000);
      const outcome = await runner.run({ args: ["--probe"], stdin, deadlineMs: 10_000, env: { MSTAR_TEST_EXTRA: "yes" } });

      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(typeof outcome.stdout).toBe("string");
      expect(outcome.stderr).toBe("diagnostics");
      const seen = JSON.parse(outcome.stdout) as { env: Record<string, string>; stdin: string };
      // macOS CoreFoundation adds this in the Node child itself; it is not inherited from process.env.
      const observed = { ...seen.env };
      delete observed["__CF_USER_TEXT_ENCODING"];
      expect(seen.stdin).toBe(stdin);
      expect(observed).toEqual({ ...guardedEnv(home.identity.path), MSTAR_TEST_EXTRA: "yes" });
      expect(seen.env["HOME"]).toBe(home.identity.path);
      expect(seen.env["DSH_HOME"]).toBe(home.identity.path);
      expect(seen.env["OPENAI_API_KEY"]).toBeUndefined();
    } finally {
      delete process.env["OPENAI_API_KEY"];
    }
  });

  it("leaves stdin closed when the request has none", async () => {
    writeBin(`
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => { process.stdout.write("eof:" + input.length); });
`);

    const outcome = await runner.run({ args: [], deadlineMs: 10_000 });

    expect(outcome).toEqual({ ok: true, stdout: "eof:0", stderr: "" });
  });

  it("truncates stderr at its bound without failing the run", async () => {
    writeBin(`process.stderr.write("x".repeat(4096) + "TAIL");`);

    const outcome = await runner.run({ args: [], deadlineMs: 10_000, stderrLimitBytes: 16 });

    expect(outcome).toEqual({ ok: true, stdout: "", stderr: `${"x".repeat(12)}TAIL` });
  });

  it("maps a nonzero exit to EXIT_NONZERO with the redacted stderr tail", async () => {
    const secret = "sk-abcdefghijklmnopqrstuvwx";
    writeBin(`process.stderr.write("boom ${secret}\\n"); process.exit(3);`);

    const outcome = await runner.run({ args: [], deadlineMs: 10_000, stderrLimitBytes: 128 });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("EXIT_NONZERO");
    expect(outcome.message).toContain("boom");
    expect(outcome.message).toContain("[redacted]");
    expect(outcome.message).not.toContain(secret);
    expect(outcome.stderr).toContain("boom");
    expect(outcome.descendants).toBeUndefined();
  });

  // The deadline and cancel cases exercise a real process group and its SIGKILL reclaim, so they
  // cannot use fake timers.
  it("maps the deadline to TIMEOUT and leaves no process group", async () => {
    writeBin(`process.stderr.write(String(process.pid) + "\\n"); setInterval(() => {}, 1000);`);

    const outcome = await runner.run({ args: [], deadlineMs: 200 });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("TIMEOUT");
    expect(treeState(pidOf(outcome))).toBe("gone");
  });

  it("maps an aborted cancel handle to CANCELLED and leaves no process group", async () => {
    writeBin(`process.stderr.write(String(process.pid) + "\\n"); setInterval(() => {}, 1000);`);

    const outcome = await runner.run({ args: [], deadlineMs: 60_000 }, AbortSignal.timeout(300));

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("CANCELLED");
    expect(treeState(pidOf(outcome))).toBe("gone");
  });

  it("maps stdout above its bound to BAD_OUTPUT", async () => {
    writeBin(`process.stdout.write("x".repeat(4096)); setInterval(() => {}, 1000);`);

    const outcome = await runner.run({ args: [], deadlineMs: 10_000, stdoutLimitBytes: 64 });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("BAD_OUTPUT");
    expect(outcome.message).toContain("64");
  });

  it("refuses an executable that resolves outside the managed home before spawn", async () => {
    const marker = join(base, "spawned");
    const outside = join(base, "outside", "bin.js");
    mkdirSync(dirname(outside), { recursive: true });
    writeFileSync(outside, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "1");`);
    runner = createRunner({ home, executable: outside });

    const outcome = await runner.run({ args: [], deadlineMs: 1_000 });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("HOME_CHANGED");
    expect(existsSync(marker)).toBe(false);
  });

  it("maps a home whose path no longer names the bound directory to HOME_CHANGED", async () => {
    renameSync(home.identity.path, join(base, "home-moved"));
    mkdirSync(home.identity.path);

    const outcome = await runner.run({ args: [], deadlineMs: 1_000 });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("HOME_CHANGED");
  });

  it("maps a missing interpreter to EXECUTABLE_MISSING", async () => {
    runner = createRunner({ home, executable, node: join(base, "missing-node") });

    const outcome = await runner.run({ args: [], deadlineMs: 1_000 });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("EXECUTABLE_MISSING");
  });

  it("maps a descendant that survives reclaim to DESCENDANTS_ALIVE", async () => {
    writeBin("");
    vi.resetModules();
    // The runner hard-codes the P11 primitives, so the survivor branch is reached by replacing the
    // module for a dynamically imported copy of the runner.
    vi.doMock("./process.ts", async (importOriginal) => {
      const actual = await importOriginal<typeof ProcessTree>();
      const child: TreeChild = {
        pid: 4321,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        stdin: null,
        exited: Promise.resolve({ code: 0, signal: null }),
        deadline: { expired: false },
        spawnError: undefined,
        outputForced: false,
        terminate: () => undefined,
        forceClose: () => undefined,
      };
      const collected: Collected = {
        exit: { code: 0, signal: null },
        stdout: "",
        stderr: "",
        stdoutOversized: false,
        forced: false,
        descendants: "alive",
      };
      return {
        ...actual,
        launchTree: () => child,
        collectTree: async () => collected,
      };
    });
    try {
      const { createRunner: createMockedRunner } = await import("./runner.ts");
      const outcome = await createMockedRunner({ home, executable }).run({ args: [], deadlineMs: 1_000 });

      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.code).toBe("DESCENDANTS_ALIVE");
      expect(outcome.descendants).toBe("alive");
    } finally {
      vi.doUnmock("./process.ts");
      vi.resetModules();
    }
  });
});
