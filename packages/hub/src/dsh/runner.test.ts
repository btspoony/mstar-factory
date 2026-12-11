import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { getEventListeners } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { factoryId } from "@mstar-factory/node";
import { guardedEnv } from "./guard.ts";
import { openManagedHome, resolveManagedHome, type ManagedHome } from "./managed-home.ts";
import { treeState } from "./process.ts";
import { createRunner, type DshRunner } from "./runner.ts";
import {
  createAttemptReadyDir,
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
  MCP_TOOL_NAME,
  type ReceiptExpectation,
} from "../factory-mcp/readiness.ts";
import type { CarrierLaunch } from "../factory-carrier.ts";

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
  const pid = Number(outcome.stderr.trim().split("\n")[0]);
  // A missing pid is not evidence of death: an empty string would coerce to the pid-0 sentinel.
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`the fake runtime reported no pid: ${JSON.stringify(outcome.stderr)}`);
  return pid;
}

/** Bounded poll for a killed process to leave the process table; real process death is the behavior under test. */
async function awaitDead(pid: number): Promise<boolean> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), "dsh-runner-"));
  const stateDir = join(base, "state");
  mkdirSync(stateDir);
  const resolved = resolveManagedHome(join(base, "home"), stateDir);
  if (!resolved.ok) throw new Error(resolved.message);
  home = await openManagedHome(resolved);
  executable = join(home.identity.path, RUNTIME_PATH);
  runner = createRunner({ home, executable, node: process.execPath });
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

  it("carries the trusted factory context and cannot be overridden by the request env", async () => {
    writeBin(`
process.stdout.write(JSON.stringify({ env: process.env }));
`);

    const outcome = await runner.run({
      args: ["--probe"],
      deadlineMs: 10_000,
      env: { MSTAR_FACTORY_ID: "forged", MSTAR_FACTORY_DIR: "/forged" },
      factoryContext: {
        factoryId: factoryId("factory-1"),
        factoryDir: "/state/factories/factory-1",
      },
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const seen = JSON.parse(outcome.stdout) as { env: Record<string, string> };
    expect(seen.env["MSTAR_FACTORY_ID"]).toBe("factory-1");
    expect(seen.env["MSTAR_FACTORY_DIR"]).toBe("/state/factories/factory-1");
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

  it("retains the bounded redacted stderr tail on a signal exit", async () => {
    const secret = "sk-abcdefghijklmnopqrstuvwx";
    writeBin(`process.stderr.write("signal-boom ${secret}", () => process.kill(process.pid, "SIGTERM"));`);

    const outcome = await runner.run({ args: [], deadlineMs: 10_000 });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("EXIT_NONZERO");
    expect(outcome.message).toContain("SIGTERM");
    expect(outcome.message).toContain("signal-boom");
    expect(outcome.message).toContain("[redacted]");
    expect(outcome.message).not.toContain(secret);
  });

  // The deadline and cancel cases exercise a real process group and its SIGKILL reclaim, so they
  // cannot use fake timers.
  it("refuses non-finite and negative limits before spawning", async () => {
    const marker = join(base, "spawned-for-invalid-limits");
    writeBin(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "1");`);

    const requests = [
      { args: [], deadlineMs: Number.POSITIVE_INFINITY },
      { args: [], deadlineMs: Number.NaN },
      { args: [], deadlineMs: 1_000, stdoutLimitBytes: Number.NaN },
      { args: [], deadlineMs: 1_000, stdoutLimitBytes: -1 },
      { args: [], deadlineMs: 1_000, stderrLimitBytes: Number.POSITIVE_INFINITY },
    ];
    for (const request of requests) {
      const outcome = await runner.run(request);
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.code).toBe("INVALID_REQUEST");
    }
    expect(existsSync(marker)).toBe(false);
  });

  it("keeps zero as a valid output bound", async () => {
    writeBin(`process.stdout.write("");`);

    const outcome = await runner.run({ args: [], deadlineMs: 10_000, stdoutLimitBytes: 0, stderrLimitBytes: 0 });

    expect(outcome).toEqual({ ok: true, stdout: "", stderr: "" });
  });

  it("classifies a synchronous launch failure without leaking the abort listener", async () => {
    runner = createRunner({ home, executable, node: "" });
    const controller = new AbortController();

    const outcome = await runner.run({ args: [], deadlineMs: 1_000 }, controller.signal);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("LAUNCH_FAILED");
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it("bounds a run whose escaped descendant keeps inherited stdin open", async () => {
    writeBin(`
const { spawn } = require("node:child_process");
const descendant = spawn(process.execPath, ["-e", "setTimeout(() => {}, 3000)"], {
  detached: true,
  stdio: ["inherit", "inherit", "inherit"],
});
descendant.unref();
process.stdout.write("leader-done");
`);
    const started = Date.now();

    const outcome = await runner.run({ args: [], stdin: "x".repeat(1024 * 1024), deadlineMs: 30_000 });
    const elapsed = Date.now() - started;

    // The forced-close bound (2 s) releases the pending write; the caller must never hang on it.
    expect(elapsed).toBeLessThan(5_000);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("BAD_OUTPUT");
  });

  it("keeps cancellation ahead of an incomplete stdin write", async () => {
    writeBin(`setInterval(() => {}, 1000);`);

    const outcome = await runner.run({ args: [], stdin: "x".repeat(1024 * 1024), deadlineMs: 60_000 }, AbortSignal.timeout(300));

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("CANCELLED");
  });

  it("refuses a run whose stdin the child did not read in full", async () => {
    writeBin(`process.exit(0);`);

    const outcome = await runner.run({ args: [], stdin: "x".repeat(1024 * 1024), deadlineMs: 10_000 });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("STDIN_FAILED");
  });

  it("classifies a pre-aborted cancel before the deadline can", async () => {
    const outcome = await runner.run({ args: [], deadlineMs: 0 }, AbortSignal.abort());

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("CANCELLED");
  });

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
    runner = createRunner({ home, executable: outside, node: process.execPath });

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

  it("keeps an operator cancel ahead of a changed home", async () => {
    renameSync(home.identity.path, join(base, "home-moved"));
    mkdirSync(home.identity.path);

    const outcome = await runner.run({ args: [], deadlineMs: 1_000 }, AbortSignal.abort());

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("CANCELLED");
  });

  it("maps a missing interpreter to EXECUTABLE_MISSING", async () => {
    runner = createRunner({ home, executable, node: join(base, "missing-node") });

    const outcome = await runner.run({ args: [], deadlineMs: 1_000 });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("EXECUTABLE_MISSING");
  });

  it("reports a same-group survivor as DESCENDANTS_ALIVE and reaps it", async () => {
    const pidFile = join(base, "sleeper.pid");
    writeBin(`
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
sleeper.unref();
writeFileSync(process.argv[2], String(sleeper.pid));
process.stdout.write("done");
`);

    const outcome = await runner.run({ args: [pidFile], deadlineMs: 10_000 });
    const sleeperPid = Number(readFileSync(pidFile, "utf8"));

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("DESCENDANTS_ALIVE");
    expect(outcome.descendants).toBe("alive");
    expect(outcome.stdout).toBe("done");
    expect(await awaitDead(sleeperPid)).toBe(true);
  });

  it("reports a survivor behind a nonzero exit as DESCENDANTS_ALIVE with the diagnostic", async () => {
    const pidFile = join(base, "failed-sleeper.pid");
    writeBin(`
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
sleeper.unref();
writeFileSync(process.argv[2], String(sleeper.pid));
process.stderr.write("leader-failed");
process.exit(3);
`);

    const outcome = await runner.run({ args: [pidFile], deadlineMs: 10_000 });
    const sleeperPid = Number(readFileSync(pidFile, "utf8"));

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("DESCENDANTS_ALIVE");
    expect(outcome.descendants).toBe("alive");
    expect(outcome.message).toContain("exit 3");
    expect(outcome.message).toContain("leader-failed");
    expect(await awaitDead(sleeperPid)).toBe(true);
  });

  it("reports a survivor behind a signal exit as DESCENDANTS_ALIVE with the diagnostic", async () => {
    const pidFile = join(base, "signaled-sleeper.pid");
    writeBin(`
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
sleeper.unref();
writeFileSync(process.argv[2], String(sleeper.pid));
process.stderr.write("leader-signaled", () => process.kill(process.pid, "SIGTERM"));
`);

    const outcome = await runner.run({ args: [pidFile], deadlineMs: 10_000 });
    const sleeperPid = Number(readFileSync(pidFile, "utf8"));

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("DESCENDANTS_ALIVE");
    expect(outcome.descendants).toBe("alive");
    expect(outcome.message).toContain("SIGTERM");
    expect(outcome.message).toContain("leader-signaled");
    expect(await awaitDead(sleeperPid)).toBe(true);
  });
});

describe("carrier readiness gate", () => {
  const ATTEMPT = "cell.ready:cell-1:1";
  const factoryContext = () => ({ factoryId: factoryId("factory-1"), factoryDir: join(base, "factory") });

  function launch(attemptId = ATTEMPT): CarrierLaunch {
    const readyDir = createAttemptReadyDir(join(base, "factory"), attemptId);
    const expected: ReceiptExpectation = {
      factoryId: factoryId("factory-1"),
      attemptId,
      serverName: MCP_SERVER_NAME,
      protocolVersion: MCP_PROTOCOL_VERSION,
      tools: [MCP_TOOL_NAME],
    };
    return {
      attemptId,
      mcpEntry: "/hub/factory-mcp/server.ts",
      pluginEntry: "/hub/dsh/profiles/factory-carrier-plugin.ts",
      mcpClientEntry: "/managed/runtime/node_modules/@deepseek-ai/dsh-mcp-client/lib/index.js",
      readyDir,
      expected,
    };
  }

  /**
   * The fake dsh proves ordering itself: any stdin before both proofs is a violation. `ack` chooses
   * whether the client acknowledgement is written at all, which is the withheld-tools-list case.
   * `land` chooses when the landing proofs appear: after the receipt they prove, as production does;
   * before the client receipt, so a test cannot observe a complete receipt pair without them; or
   * never, which is the proof a bound-time observation may not fall back on.
   */
  function writeReadinessBin(options: {
    readonly delayMs: number;
    readonly tools?: readonly string[];
    readonly ack?: "client" | "none";
    readonly land?: "after" | "before" | "none";
  }): void {
    const land = options.land ?? "after";
    const serverReceipt = `writeFileSync(dir + "/mcp-ready.json", receipt);`;
    const clientReceipt = options.ack === "none" ? "" : `writeFileSync(dir + "/dsh-ready.json", receipt);`;
    const serverLanding = `writeFileSync(dir + "/mcp-landed.json", landing());`;
    const clientLanding = options.ack === "none" ? "" : `writeFileSync(dir + "/dsh-landed.json", landing());`;
    const writes =
      land === "none"
        ? [serverReceipt, clientReceipt]
        : land === "before"
          ? [serverLanding, clientLanding, serverReceipt, clientReceipt]
          : [serverReceipt, serverLanding, clientReceipt, clientLanding];
    writeBin(`
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const dir = process.env.MSTAR_FACTORY_READY_DIR;
const attemptId = JSON.parse(readFileSync(dir + "/attempt.json", "utf8")).attemptId;
process.stderr.write(String(process.pid));
let ready = false;
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  if (!ready) writeFileSync(dir + "/violation", "stdin before ready");
  input += chunk;
});
${options.delayMs < 0 ? "" : `setTimeout(() => {
  ready = true;
  const receipt = JSON.stringify({
    factoryId: process.env.MSTAR_FACTORY_ID,
    attemptId,
    serverName: "factory",
    protocolVersion: "2025-11-25",
    tools: ${JSON.stringify(options.tools ?? ["escalate_to_human"])},
    readyAt: new Date().toISOString(),
  });
  const landing = () => JSON.stringify({
    factoryId: process.env.MSTAR_FACTORY_ID,
    attemptId,
    serverName: "factory",
    protocolVersion: "2025-11-25",
    landedNs: process.hrtime.bigint().toString(),
  });
  ${writes.join("\n  ")}
}, ${options.delayMs});`}
process.stdin.on("end", () => {
  process.stdout.write(JSON.stringify({ input, violation: existsSync(dir + "/violation") }));
});
`);
  }

  it("writes the task input once, after the exact receipt", async () => {
    writeReadinessBin({ delayMs: 50 });
    const carrier = launch();

    const outcome = await runner.run({
      args: [],
      stdin: "task input",
      deadlineMs: 10_000,
      carrier,
      factoryContext: factoryContext(),
      readinessWaitMs: 2_000,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(JSON.parse(outcome.stdout)).toEqual({ input: "task input", violation: false });
  });

  it("refuses a non-positive readiness bound before spawning", async () => {
    // The bound is launch-relative: zero or negative can only expire before the first check, so it
    // is a caller error rather than a proof that is refused after the child already exists.
    const marker = join(base, "spawned-for-invalid-wait");
    writeBin(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "1");`);

    for (const readinessWaitMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const outcome = await runner.run({
        args: [],
        deadlineMs: 10_000,
        carrier: launch(),
        factoryContext: factoryContext(),
        readinessWaitMs,
      });
      expect(outcome.ok, String(readinessWaitMs)).toBe(false);
      if (outcome.ok) return;
      expect(outcome.code, String(readinessWaitMs)).toBe("INVALID_REQUEST");
      expect(outcome.message).toContain("readinessWaitMs");
    }
    expect(existsSync(marker)).toBe(false);
  });

  it("writes the task input when a landing proof admits a receipt first observed at the bound", async () => {
    // Both landing proofs are published before the receipts they prove, so the pair is never
    // observable without them. Every clock sample taken after that pair is 10 s ahead, so the first
    // observation of it already lies past the 4 s launch bound; the landings were sampled inside the
    // budget, so the wait admits the proof and the handoff, which may not recheck the bound that
    // verdict already satisfied, writes the input.
    writeReadinessBin({ delayMs: 20, land: "before" });
    const carrier = launch();
    const realNow = performance.now.bind(performance);
    const clientProof = join(carrier.readyDir, "dsh-ready.json");
    const spy = vi.spyOn(performance, "now").mockImplementation(() => {
      const real = realNow();
      return existsSync(clientProof) ? real + 10_000 : real;
    });
    try {
      const outcome = await runner.run({
        args: [],
        stdin: "task input",
        deadlineMs: 10_000,
        carrier,
        factoryContext: factoryContext(),
        readinessWaitMs: 4_000,
      });

      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(JSON.parse(outcome.stdout)).toEqual({ input: "task input", violation: false });
      expect(outcome.stdinWritten).toBe("task input".length);
    } finally {
      spy.mockRestore();
    }
  });

  it("writes no stdin when the receipt never arrives and kills the tree", async () => {
    writeReadinessBin({ delayMs: -1 });
    const carrier = launch();

    const outcome = await runner.run({
      args: [],
      stdin: "task input",
      deadlineMs: 10_000,
      carrier,
      factoryContext: factoryContext(),
      readinessWaitMs: 200,
    });
    const pid = pidOf({ stderr: outcome.stderr });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("CARRIER_UNAVAILABLE");
    expect(existsSync(join(carrier.readyDir, "violation"))).toBe(false);
    expect(await awaitDead(pid)).toBe(true);
  });

  it("writes no stdin when only the server health receipt arrives", async () => {
    writeReadinessBin({ delayMs: 20, ack: "none" });
    const carrier = launch();

    const outcome = await runner.run({
      args: [],
      stdin: "task input",
      deadlineMs: 10_000,
      carrier,
      factoryContext: factoryContext(),
      readinessWaitMs: 200,
    });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("CARRIER_UNAVAILABLE");
    // The server wrote its health proof; the client never acknowledged, so nothing was admitted.
    expect(existsSync(join(carrier.readyDir, "mcp-ready.json"))).toBe(true);
    expect(existsSync(join(carrier.readyDir, "dsh-ready.json"))).toBe(false);
    // The unadmitted child was killed before its stdin handler could see any byte.
    expect(outcome.stderr).not.toContain('"violation":true');
  });

  it("writes no stdin when the deadline expires inside the final receipt read", async () => {
    writeReadinessBin({ delayMs: 0 });
    const carrier = launch();

    const outcome = await runner.run({
      args: [],
      stdin: "task input",
      deadlineMs: 30_000,
      carrier,
      factoryContext: factoryContext(),
      readinessWaitMs: 500,
      // The callback runs after the last accepted read and before the resample.
      admissionProbe: () => {
        const until = performance.now() + 600;
        while (performance.now() < until) {
          // Deliberate busy wait: the admission bound crosses inside the last read.
        }
      },
    });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("CARRIER_UNAVAILABLE");
    expect(outcome.stdout).not.toContain("task input");
    expect(existsSync(join(carrier.readyDir, "dsh-ready.json"))).toBe(true);
  });

  it("writes no stdin when a slow final closed-marker read crosses the deadline", async () => {
    writeReadinessBin({ delayMs: 0 });
    const carrier = launch();

    const outcome = await runner.run({
      args: [],
      stdin: "task input",
      deadlineMs: 30_000,
      carrier,
      factoryContext: factoryContext(),
      readinessWaitMs: 400,
      closedReadProbe: () => {
        // The closed-marker read itself is the slow step: it spends the whole budget, so only the
        // resample after it can catch the crossing.
        const until = performance.now() + 500;
        while (performance.now() < until) {
          // Deliberate busy wait: this is the read under test.
        }
      },
    });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("CARRIER_UNAVAILABLE");
    expect(outcome.stdout).not.toContain("task input");
  });

  it("writes no stdin when the invalidation is published inside the final receipt read", async () => {
    writeReadinessBin({ delayMs: 0 });
    const carrier = launch();

    const outcome = await runner.run({
      args: [],
      stdin: "task input",
      deadlineMs: 30_000,
      carrier,
      factoryContext: factoryContext(),
      readinessWaitMs: 2_000,
      admissionProbe: () => {
        // Both proofs exist; the loss lands between the accepted read and its resample.
        writeFileSync(
          join(carrier.readyDir, "dsh-closed.json"),
          JSON.stringify({
            factoryId: carrier.expected.factoryId,
            attemptId: carrier.expected.attemptId,
            serverName: carrier.expected.serverName,
            state: "closed",
            reason: "connection-lost",
            closedAt: new Date().toISOString(),
          }),
        );
      },
    });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("CARRIER_UNAVAILABLE");
    expect(outcome.stdout).not.toContain("task input");
  });

  it("writes no stdin when the deadline crosses during the read without a landing proof", async () => {
    // The receipts appear without their post-link landing proofs, and the clock jumps past the
    // admission bound the moment the pair exists: the read succeeded, but nothing proves the pair
    // timely, so the at-bound observation is refused instead of admitted.
    writeReadinessBin({ delayMs: 0, land: "none" });
    const carrier = launch();
    const realNow = performance.now.bind(performance);
    let crossed = false;
    const spy = vi.spyOn(performance, "now").mockImplementation(() => {
      if (!crossed && existsSync(join(carrier.readyDir, "dsh-ready.json"))) crossed = true;
      return realNow() + (crossed ? 10_000 : 0);
    });
    try {
      const outcome = await runner.run({
        args: [],
        stdin: "task input",
        deadlineMs: 30_000,
        carrier,
        factoryContext: factoryContext(),
        readinessWaitMs: 1_000,
      });

      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.code).toBe("CARRIER_UNAVAILABLE");
      expect(outcome.stdout).not.toContain("task input");
      // Both proofs were written by the child: the refusal is the crossed deadline, not a missing proof.
      expect(existsSync(join(carrier.readyDir, "dsh-ready.json"))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("writes no stdin when the invalidation lands after the proofs", async () => {
    // The child writes both proofs, then its own closed receipt before the pre-input recheck.
    writeBin(`
const { readFileSync, writeFileSync } = require("node:fs");
const dir = process.env.MSTAR_FACTORY_READY_DIR;
const attemptId = JSON.parse(readFileSync(dir + "/attempt.json", "utf8")).attemptId;
process.stderr.write(String(process.pid));
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
setTimeout(() => {
  const receipt = JSON.stringify({
    factoryId: process.env.MSTAR_FACTORY_ID,
    attemptId,
    serverName: "factory",
    protocolVersion: "2025-11-25",
    tools: ["escalate_to_human"],
    readyAt: new Date().toISOString(),
  });
  writeFileSync(dir + "/mcp-ready.json", receipt);
  writeFileSync(dir + "/dsh-ready.json", receipt);
  writeFileSync(dir + "/dsh-closed.json", JSON.stringify({
    factoryId: process.env.MSTAR_FACTORY_ID,
    attemptId,
    serverName: "factory",
    state: "closed",
    reason: "connection-lost",
    closedAt: new Date().toISOString(),
  }));
}, 20);
process.stdin.on("end", () => {
  process.stdout.write(JSON.stringify({ input }));
});
`);
    const carrier = launch();

    const outcome = await runner.run({
      args: [],
      stdin: "task input",
      deadlineMs: 10_000,
      carrier,
      factoryContext: factoryContext(),
      readinessWaitMs: 2_000,
    });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("CARRIER_UNAVAILABLE");
    expect(outcome.stdout).not.toContain("task input");
  });

  it("refuses a wrong roster before any stdin", async () => {
    writeReadinessBin({ delayMs: 0, tools: ["other_tool"] });
    const carrier = launch();

    const outcome = await runner.run({
      args: [],
      stdin: "task input",
      deadlineMs: 10_000,
      carrier,
      factoryContext: factoryContext(),
      readinessWaitMs: 200,
    });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("CARRIER_UNAVAILABLE");
    expect(existsSync(join(carrier.readyDir, "violation"))).toBe(false);
  });

  it("refuses a failing child before any stdin", async () => {
    writeBin(`
const { writeFileSync } = require("node:fs");
const dir = process.env.MSTAR_FACTORY_READY_DIR;
let input = "";
process.stdin.on("data", (chunk) => { input += chunk; writeFileSync(dir + "/violation", input); });
process.exit(2);
`);
    const carrier = launch();

    const outcome = await runner.run({
      args: [],
      stdin: "task input",
      deadlineMs: 10_000,
      carrier,
      factoryContext: factoryContext(),
      readinessWaitMs: 200,
    });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("CARRIER_UNAVAILABLE");
    expect(existsSync(join(carrier.readyDir, "violation"))).toBe(false);
  });
});
