import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { getEventListeners } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  awaitExit,
  awaitTreeGone,
  collectHeadless,
  collectTree,
  launchTree,
  shutdownFailure,
  terminateAndReclaim,
  terminateTree,
  treeState,
  type TreeChild,
} from "./process.ts";
import { CREDENTIAL_SHAPES } from "./redact.ts";

const created: string[] = [];
const tracked: number[] = [];

function directory(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

function script(dir: string, name: string, source: string): string {
  const file = join(dir, name);
  writeFileSync(file, source);
  return file;
}

/** The descendant pid the leader recorded; polling because the write follows the spawn. */
async function recorded(file: string): Promise<number> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      const text = readFileSync(file, "utf8").trim();
      if (text.length > 0) return Number(text);
    } catch {
      // Not written yet.
    }
    if (Date.now() >= deadline) throw new Error(`no pid recorded in ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Bounded poll for ESRCH, because a killed process is briefly still a zombie. */
async function awaitDead(pid: number): Promise<boolean> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    if (!alive(pid)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function waitForFile(file: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      readFileSync(file);
      return;
    } catch {
      if (Date.now() >= deadline) throw new Error(`no file at ${file}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

afterEach(() => {
  for (const pid of tracked.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A leader that spawns one long-lived descendant in its own group and records that pid. */
const LEADER_WITH_DESCENDANT = `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const descendant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(process.argv[2], String(descendant.pid));
setInterval(() => {}, 1000);
`;

describe("process-tree supervision", () => {
  it("reaps a descendant with the group on SIGKILL", async () => {
    const dir = directory("dsh-tree-");
    const pidFile = join(dir, "descendant.pid");
    const leader = script(dir, "leader.cjs", LEADER_WITH_DESCENDANT);
    const child = launchTree(process.execPath, [leader, pidFile], { deadlineMs: 60_000 });
    const descendantPid = await recorded(pidFile);
    tracked.push(descendantPid);

    terminateTree(child, "SIGKILL");
    await child.exited;

    expect(await awaitTreeGone(child.pid)).toBe("gone");
    expect(await awaitDead(descendantPid)).toBe(true);
  });

  it("leaves the descendant alive without a group (the negative control)", async () => {
    const dir = directory("dsh-tree-");
    const pidFile = join(dir, "descendant.pid");
    const leader = script(dir, "leader.cjs", LEADER_WITH_DESCENDANT);
    const child = spawn(process.execPath, [leader, pidFile], { stdio: "ignore" });
    const descendantPid = await recorded(pidFile);
    tracked.push(descendantPid);

    expect(child.pid).toBeDefined();
    const exited = new Promise((resolve) => child.once("exit", resolve));
    process.kill(child.pid as number, "SIGKILL");
    await exited;

    // The group is what reaps it: without one, the orphan keeps running until this test kills it.
    expect(alive(descendantPid)).toBe(true);
    process.kill(descendantPid, "SIGKILL");
    expect(await awaitDead(descendantPid)).toBe(true);
  });

  it("reports a group alive after its leader exits, until the group is terminated", async () => {
    const dir = directory("dsh-tree-");
    const pidFile = join(dir, "descendant.pid");
    const leader = script(
      dir,
      "leader.cjs",
      `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const descendant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
descendant.unref();
writeFileSync(process.argv[2], String(descendant.pid));
`,
    );
    const child = launchTree(process.execPath, [leader, pidFile], { deadlineMs: 60_000 });
    const descendantPid = await recorded(pidFile);
    tracked.push(descendantPid);
    await child.exited;

    expect(treeState(child.pid)).toBe("alive");

    terminateTree(child, "SIGKILL");
    expect(await awaitTreeGone(child.pid)).toBe("gone");
    expect(alive(descendantPid)).toBe(false);
  });

  it("fires the deadline and leaves no group", async () => {
    const dir = directory("dsh-tree-");
    const leader = script(dir, "leader.cjs", "setInterval(() => {}, 1000);");
    const child = launchTree(process.execPath, [leader], { deadlineMs: 100 });
    tracked.push(child.pid);

    await child.exited;

    expect(child.deadline.expired).toBe(true);
    expect(await awaitTreeGone(child.pid)).toBe("gone");
  });

  it("keeps a SIGTERM-ignoring descendant alive until SIGKILL", async () => {
    const dir = directory("dsh-tree-");
    const pidFile = join(dir, "descendant.pid");
    const readyFile = join(dir, "descendant.ready");
    const leader = script(
      dir,
      "leader.cjs",
      `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const descendant = spawn(
  process.execPath,
  [
    "-e",
    "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.argv[1], '1'); setInterval(() => {}, 1000)",
    process.argv[3],
  ],
  { stdio: "ignore" },
);
writeFileSync(process.argv[2], String(descendant.pid));
setInterval(() => {}, 1000);
`,
    );
    const child = launchTree(process.execPath, [leader, pidFile, readyFile], { deadlineMs: 60_000 });
    const descendantPid = await recorded(pidFile);
    tracked.push(descendantPid);
    await waitForFile(readyFile);

    terminateTree(child, "SIGTERM");
    await child.exited;
    expect(await awaitTreeGone(child.pid, { timeoutMs: 300 })).toBe("alive");

    terminateTree(child, "SIGKILL");
    expect(await awaitTreeGone(child.pid)).toBe("gone");
    expect(await awaitDead(descendantPid)).toBe(true);
  });

  it("terminates the tree on abort and releases its listener after collection", async () => {
    const dir = directory("dsh-tree-");
    const leader = script(dir, "leader.cjs", "setInterval(() => {}, 1000);");
    const controller = new AbortController();
    const child = launchTree(process.execPath, [leader], { deadlineMs: 60_000, signal: controller.signal });
    tracked.push(child.pid);

    const pending = collectTree(child, { stdoutBytes: 1_024, stderrBytes: 1_024 });
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
    controller.abort();
    const collected = await pending;

    expect(collected.aborted).toBe(true);
    expect(await awaitTreeGone(child.pid)).toBe("gone");
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it("refuses a pre-aborted signal before spawning anything", async () => {
    const dir = directory("dsh-tree-");
    const marker = join(dir, "spawned");
    const leader = script(dir, "leader.cjs", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "1");`);

    expect(() => launchTree(process.execPath, [leader], { deadlineMs: 60_000, signal: AbortSignal.abort() })).toThrow(
      "the launch signal was already aborted",
    );
    expect(existsSync(marker)).toBe(false);
  });

  it("terminates a live group when aborted after the leader exited but before collection finishes", async () => {
    const dir = directory("dsh-tree-");
    const pidFile = join(dir, "descendant.pid");
    const leader = script(
      dir,
      "leader.cjs",
      `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const descendant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
descendant.unref();
writeFileSync(process.argv[2], String(descendant.pid));
process.stdout.write("leader-done");
`,
    );
    const controller = new AbortController();
    const child = launchTree(process.execPath, [leader, pidFile], { deadlineMs: 60_000, signal: controller.signal });
    const descendantPid = await recorded(pidFile);
    tracked.push(descendantPid);

    const pending = collectTree(child, { stdoutBytes: 1_024, stderrBytes: 1_024 });
    await child.exited;
    expect(treeState(child.pid)).toBe("alive");
    controller.abort();
    const collected = await pending;

    expect(collected.aborted).toBe(true);
    expect(await awaitTreeGone(child.pid)).toBe("gone");
    expect(await awaitDead(descendantPid)).toBe(true);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it("retries a transient unverified sample until the group is gone", async () => {
    let samples = 0;
    const kill = (): true => {
      samples += 1;
      throw Object.assign(new Error(samples < 3 ? "EPERM" : "ESRCH"), { code: samples < 3 ? "EPERM" : "ESRCH" });
    };

    expect(await awaitTreeGone(4242, { kill, timeoutMs: 2_000, pollMs: 5 })).toBe("gone");
    expect(samples).toBe(3);
  });

  it("fails closed when the group stays unverified until the bound", async () => {
    const kill = (): true => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    };

    expect(await awaitTreeGone(4242, { kill, timeoutMs: 30, pollMs: 5 })).toBe("unverified");
  });

  it("does not signal a group the OS already released", async () => {
    const signals: string[] = [];
    const child = {
      pid: 4242,
      exited: Promise.resolve({ code: 0, signal: null }),
      terminate: (signal?: string) => signals.push(signal ?? "SIGKILL"),
      forceClose: () => signals.push("forceClose"),
    } as unknown as TreeChild;
    const kill = (): never => {
      throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    };

    // A released group may already be reused: observing first must keep it unsignalled.
    expect(await terminateAndReclaim(child, { kill })).toBe("gone");
    expect(signals).toEqual([]);
  });

  it("keeps a gone observation across the exit wait instead of re-probing a reused group", async () => {
    const signals: string[] = [];
    const probes: number[] = [];
    const child = {
      pid: 4244,
      exited: new Promise((resolve) => {
        setTimeout(() => resolve({ code: 0, signal: null }), 5);
      }),
      terminate: () => signals.push("SIGKILL"),
      forceClose: () => signals.push("forceClose"),
    } as unknown as TreeChild;
    const kill = (): true => {
      probes.push(probes.length);
      // Only the first sample says gone; a later sample describes a reused live group.
      if (probes.length === 1) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      return true;
    };

    // The observation is final: a group gone before the wait is neither re-probed nor signalled.
    expect(await terminateAndReclaim(child, { kill })).toBe("gone");
    expect(probes).toHaveLength(1);
    expect(signals).toEqual([]);
  });

  it("stops a live group and proves it gone", async () => {
    const signals: string[] = [];
    let release = (): void => undefined;
    const child = {
      pid: 4243,
      exited: new Promise((resolve) => {
        release = () => resolve({ code: 0, signal: null });
      }),
      terminate: () => {
        signals.push("SIGKILL");
        release();
      },
      forceClose: () => undefined,
    } as unknown as TreeChild;
    let samples = 0;
    const kill = (): true => {
      samples += 1;
      if (samples === 1) return true;
      throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    };

    expect(await terminateAndReclaim(child, { kill, timeoutMs: 100, pollMs: 5 })).toBe("gone");
    expect(signals).toEqual(["SIGKILL"]);
  });

  it("uses taskkill /T /F and never a negative pid on win32", async () => {
    const commands: string[][] = [];
    const kills: number[] = [];
    const child = { pid: 4321 } as TreeChild;

    terminateTree(child, "SIGKILL", {
      platform: "win32",
      kill: (pid) => {
        kills.push(pid);
        return true;
      },
      taskkill: (args) => commands.push([...args]),
    });

    expect(commands).toEqual([["/PID", "4321", "/T", "/F"]]);
    expect(kills).toEqual([]);
  });

  it("settles at the deadline when an escaped descendant holds stdio", async () => {
    const dir = directory("dsh-tree-");
    const pidFile = join(dir, "descendant.pid");
    const leader = script(
      dir,
      "leader.cjs",
      `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const descendant = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
  detached: true,
  stdio: "inherit",
});
descendant.unref();
writeFileSync(process.argv[2], String(descendant.pid));
setInterval(() => {}, 1000);
`,
    );
    const child = launchTree(process.execPath, [leader, pidFile], { deadlineMs: 100 });
    const descendantPid = await recorded(pidFile);
    tracked.push(descendantPid);
    const started = Date.now();

    const settledExit = await Promise.race([
      child.exited,
      new Promise<null>((resolve) => {
        const timer = setTimeout(() => resolve(null), 3_000);
        timer.unref();
      }),
    ]);

    expect(settledExit).not.toBeNull();
    expect(child.deadline.expired).toBe(true);
    expect(child.outputForced).toBe(true);
    expect(Date.now() - started).toBeLessThan(2_000);
    // The escaped descendant is not reaped; the supervisor only stops waiting for its pipes.
    expect(alive(descendantPid)).toBe(true);
    process.kill(descendantPid, "SIGKILL");
    expect(await awaitDead(descendantPid)).toBe(true);
  });

  it("settles after an ordinary exit when an escaped descendant holds stdio", async () => {
    const dir = directory("dsh-tree-");
    const pidFile = join(dir, "descendant.pid");
    const leader = script(
      dir,
      "leader.cjs",
      `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const descendant = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
  detached: true,
  stdio: "inherit",
});
descendant.unref();
writeFileSync(process.argv[2], String(descendant.pid));
`,
    );
    const child = launchTree(process.execPath, [leader, pidFile], { deadlineMs: 60_000 });
    const descendantPid = await recorded(pidFile);
    tracked.push(descendantPid);
    const started = Date.now();

    const settled = await Promise.race([
      child.exited.then(() => true),
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 5_000);
        timer.unref();
      }),
    ]);

    expect(settled).toBe(true);
    expect(child.outputForced).toBe(true);
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(alive(descendantPid)).toBe(true);
    process.kill(descendantPid, "SIGKILL");
    expect(await awaitDead(descendantPid)).toBe(true);
  });

  it("settles the exit wait within its grace plus kill bound when the child never exits", async () => {
    const never: TreeChild = {
      pid: 999_998,
      exited: new Promise(() => undefined),
      deadline: { expired: false },
      spawnError: undefined,
      stdout: null,
      stderr: null,
      stdin: null,
      terminate: () => undefined,
    } as unknown as TreeChild;
    const started = Date.now();

    const result = await awaitExit(never, { exitMs: 50, killMs: 50 }, { platform: "win32", taskkill: () => undefined });

    expect(result).toEqual({ code: null, signal: null, escalated: true });
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe("collectTree", () => {
  it("returns both pipes in full and the reaped group", async () => {
    const dir = directory("dsh-collect-");
    const childScript = script(dir, "child.cjs", 'process.stdout.write("out\\n"); process.stderr.write("err\\n");');
    const child = launchTree(process.execPath, [childScript], { deadlineMs: 60_000 });

    const collected = await collectTree(child, { stdoutBytes: 1_024, stderrBytes: 1_024 });

    expect(collected.exit).toEqual({ code: 0, signal: null });
    expect(collected.stdout).toBe("out\n");
    expect(collected.stderr).toBe("err\n");
    expect(collected.stdoutOversized).toBe(false);
    expect(collected.forced).toBe(false);
    expect(collected.descendants).toBe("gone");
  });

  it("keeps the pre-reclaim state when a same-group sleeper outlives its leader, and reaps it", async () => {
    const dir = directory("dsh-collect-");
    const pidFile = join(dir, "sleeper.pid");
    const childScript = script(
      dir,
      "child.cjs",
      `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
sleeper.unref();
writeFileSync(process.argv[2], String(sleeper.pid));
process.stdout.write("done");
`,
    );
    const child = launchTree(process.execPath, [childScript, pidFile], { deadlineMs: 60_000 });
    const collecting = collectTree(child, { stdoutBytes: 1_024, stderrBytes: 1_024 });
    const sleeperPid = await recorded(pidFile);
    tracked.push(sleeperPid);

    const collected = await collecting;

    expect(collected.stdout).toBe("done");
    expect(collected.descendantsBeforeReclaim).toBe("alive");
    expect(collected.descendants).toBe("gone");
    expect(treeState(child.pid)).toBe("gone");
    expect(await awaitDead(sleeperPid)).toBe(true);
  });

  it("keeps a finite-lived descendant from the leader exit snapshot", async () => {
    const dir = directory("dsh-collect-");
    const pidFile = join(dir, "finite.pid");
    const childScript = script(
      dir,
      "child.cjs",
      `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const descendant = spawn(process.execPath, ["-e", "setTimeout(() => {}, 300)"], { stdio: "ignore" });
descendant.unref();
writeFileSync(process.argv[2], String(descendant.pid));
`,
    );
    const child = launchTree(process.execPath, [childScript, pidFile], { deadlineMs: 60_000 });
    const collecting = collectTree(child, { stdoutBytes: 1_024, stderrBytes: 1_024 });
    const descendantPid = await recorded(pidFile);
    tracked.push(descendantPid);

    const collected = await collecting;

    // The old sample after the group poll would wait this descendant out and record `gone`.
    expect(collected.descendantsBeforeReclaim).toBe("alive");
    expect(collected.descendants).toBe("gone");
    expect(await awaitDead(descendantPid)).toBe(true);
  });

  it("keeps an inherited-pipe descendant from the leader exit snapshot", async () => {
    const dir = directory("dsh-collect-");
    const pidFile = join(dir, "holder.pid");
    const childScript = script(
      dir,
      "child.cjs",
      `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 300)"], { stdio: "inherit" });
holder.unref();
writeFileSync(process.argv[2], String(holder.pid));
`,
    );
    const child = launchTree(process.execPath, [childScript, pidFile], { deadlineMs: 60_000 });
    const collecting = collectTree(child, { stdoutBytes: 1_024, stderrBytes: 1_024 });
    const holderPid = await recorded(pidFile);
    tracked.push(holderPid);

    const collected = await collecting;

    // `exited` settles only after this holder closes the inherited pipes; a later sample loses it.
    expect(collected.descendantsBeforeReclaim).toBe("alive");
    expect(collected.descendants).toBe("gone");
    expect(await awaitDead(holderPid)).toBe(true);
  });

  it("does not signal a group already confirmed gone after a leader-exit survivor", async () => {
    const signals: string[] = [];
    const kill = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
      if (signal === 0) {
        const error: NodeJS.ErrnoException = new Error("ESRCH");
        error.code = "ESRCH";
        throw error;
      }
      signals.push(`${pid}:${String(signal)}`);
      return true;
    }) as typeof process.kill);
    try {
      const child: TreeChild = {
        pid: 999_999,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        stdin: null,
        exited: Promise.resolve({ code: 0, signal: null }),
        deadline: { expired: false },
        spawnError: undefined,
        descendantsAtLeaderExit: "alive",
        outputForced: false,
        exitedObserved: false,
        aborted: false,
        terminate: () => undefined,
        forceClose: () => undefined,
      };

      const collected = await collectTree(child, { stdoutBytes: 1_024, stderrBytes: 1_024 });

      // The historical survivor is kept for classification, but the confirmed-gone group is not signalled.
      expect(collected.descendantsBeforeReclaim).toBe("alive");
      expect(collected.descendants).toBe("gone");
      expect(signals).toEqual([]);
    } finally {
      kill.mockRestore();
    }
  });

  it("terminates the tree when stdout crosses its bound", async () => {
    const dir = directory("dsh-collect-");
    const childScript = script(dir, "child.cjs", 'process.stdout.write("x".repeat(4_096)); setInterval(() => {}, 1000);');
    const child = launchTree(process.execPath, [childScript], { deadlineMs: 60_000 });

    const collected = await collectTree(child, { stdoutBytes: 64, stderrBytes: 1_024 });

    expect(collected.stdoutOversized).toBe(true);
    expect(collected.descendants).toBe("gone");
    expect(treeState(child.pid)).toBe("gone");
  });

  it.each(["overrun", "reclaim"] as const)("uses launch termination seams for %s", async (path) => {
    const commands: string[][] = [];
    const injectedSignals: Array<NodeJS.Signals | 0> = [];
    const hostKills: Array<string | number | undefined> = [];
    const hostKill = vi.spyOn(process, "kill").mockImplementation((_pid, signal) => {
      hostKills.push(signal);
      const code = path === "reclaim" && commands.length === 0 ? "EPERM" : "ESRCH";
      throw Object.assign(new Error(code), { code });
    });
    try {
      const child = launchTree(process.execPath, ["-e", 'process.stdout.write("output");'], {
        deadlineMs: 60_000,
        platform: "win32",
        kill: (_pid, signal) => {
          injectedSignals.push(signal);
          return true;
        },
        taskkill: (args) => commands.push([...args]),
      });

      const collected = await collectTree(child, { stdoutBytes: path === "overrun" ? 1 : 1_024, stderrBytes: 1_024 });

      expect(collected.stdoutOversized).toBe(path === "overrun");
      expect(collected.descendants).toBe("gone");
      expect(commands).toEqual([["/PID", String(child.pid), "/T", "/F"]]);
      expect(injectedSignals.every((signal) => signal === 0)).toBe(true);
      expect(hostKills.every((signal) => signal === 0)).toBe(true);
    } finally {
      hostKill.mockRestore();
    }
  });

  it("truncates stderr at its bound without failing the collection", async () => {
    const dir = directory("dsh-collect-");
    const childScript = script(dir, "child.cjs", 'process.stderr.write("abcdefghij");');
    const child = launchTree(process.execPath, [childScript], { deadlineMs: 60_000 });

    const collected = await collectTree(child, { stdoutBytes: 1_024, stderrBytes: 5 });

    expect(collected.stderr).toBe("abcde");
    expect(collected.stdoutOversized).toBe(false);
    expect(collected.exit).toEqual({ code: 0, signal: null });
  });

  it("keeps the last stderr bytes when the tail mode is requested", async () => {
    const dir = directory("dsh-collect-");
    const childScript = script(dir, "child.cjs", 'process.stderr.write("x".repeat(64) + "TAIL-MARKER");');
    const child = launchTree(process.execPath, [childScript], { deadlineMs: 60_000 });

    const collected = await collectTree(child, { stdoutBytes: 1_024, stderrBytes: 32, stderrMode: "tail" });

    expect(collected.stderr).toBe(`${"x".repeat(21)}TAIL-MARKER`);
    expect(collected.exit).toEqual({ code: 0, signal: null });
  });

  it("starts a stderr tail on a UTF-8 boundary instead of a replacement character", async () => {
    const dir = directory("dsh-collect-");
    // "中中" is six bytes; a four-byte window begins on a continuation byte of the first character.
    const childScript = script(dir, "child.cjs", 'process.stderr.write("中中");');
    const child = launchTree(process.execPath, [childScript], { deadlineMs: 60_000 });

    const collected = await collectTree(child, { stdoutBytes: 1_024, stderrBytes: 4, stderrMode: "tail" });

    expect(collected.stderr.startsWith("\uFFFD")).toBe(false);
    expect(collected.stderr).toBe("中");
    expect(collected.exit).toEqual({ code: 0, signal: null });
  });

  it("observes every chunk before the bound or the tail window drops it", async () => {
    const dir = directory("dsh-collect-");
    const childScript = script(
      dir,
      "child.cjs",
      'process.stdout.write("STDOUT-KEPT"); process.stderr.write("DROPPED-BY-THE-BOUND-0123456789");',
    );
    const child = launchTree(process.execPath, [childScript], { deadlineMs: 60_000 });
    const seen: string[] = [];

    const collected = await collectTree(
      child,
      { stdoutBytes: 1_024, stderrBytes: 8 },
      { onStdout: (text) => seen.push(text), onStderr: (text) => seen.push(text) },
    );

    // The retained stderr stops at its eight-byte head; the observation saw the rest.
    expect(collected.stderr).toBe("DROPPED-");
    expect(seen.join("")).toContain("DROPPED-BY-THE-BOUND-0123456789");
    expect(seen.join("")).toContain("STDOUT-KEPT");
  });

  it("hands the headless collection the stderr its retained tail discards", async () => {
    const dir = directory("dsh-collect-");
    // The prefix sits beyond the 64 KiB tail window, so only the observation can see it.
    const childScript = script(
      dir,
      "child.cjs",
      'process.stderr.write("sk-HEADLESS-SCAN-ONLY-0123456789\\n" + "x".repeat(70 * 1024) + "TAIL-MARKER");',
    );
    const child = launchTree(process.execPath, [childScript], { deadlineMs: 60_000 });
    const seen: string[] = [];

    const collected = await collectHeadless(child, { onStderr: (text) => seen.push(text) });

    expect(collected.stderr.includes("sk-HEADLESS-SCAN-ONLY-0123456789")).toBe(false);
    expect(collected.stderr.endsWith("TAIL-MARKER")).toBe(true);
    // What the observation carried is what the run-wide credential scan would match.
    expect(seen.join("")).toContain("sk-HEADLESS-SCAN-ONLY-0123456789");
    expect(CREDENTIAL_SHAPES.some((pattern) => pattern.test(seen.join("")))).toBe(true);
    expect(collected.exit).toEqual({ code: 0, signal: null });
  });

  it("keeps a character split across chunks whole in the observation", async () => {
    const dir = directory("dsh-collect-");
    const childScript = script(
      dir,
      "child.cjs",
      'const bytes = Buffer.from("中"); process.stdout.write(bytes.subarray(0, 1)); setImmediate(() => process.stdout.write(bytes.subarray(1)));',
    );
    const child = launchTree(process.execPath, [childScript], { deadlineMs: 60_000 });
    const seen: string[] = [];

    const collected = await collectTree(
      child,
      { stdoutBytes: 1_024, stderrBytes: 32 },
      { onStdout: (text) => seen.push(text) },
    );

    expect(collected.stdout).toBe("中");
    expect(seen.join("")).toBe("中");
  });

  it("meters stdout without retaining it in the count mode", async () => {
    const dir = directory("dsh-collect-");
    const childScript = script(dir, "child.cjs", 'process.stdout.write("x".repeat(128));');
    const child = launchTree(process.execPath, [childScript], { deadlineMs: 60_000 });

    const collected = await collectTree(child, { stdoutBytes: 1_024, stderrBytes: 32, stdoutMode: "count" });

    expect(collected.stdout).toBe("");
    expect(collected.stdoutOversized).toBe(false);
    expect(collected.exit).toEqual({ code: 0, signal: null });
  });

  it("decodes captured stdout across a character split over chunks", async () => {
    const dir = directory("dsh-collect-");
    // A multi-byte character written in two chunks must still decode as one character.
    const childScript = script(
      dir,
      "child.cjs",
      'const bytes = Buffer.from("中"); process.stdout.write(bytes.subarray(0, 1)); setImmediate(() => process.stdout.write(bytes.subarray(1)));',
    );
    const child = launchTree(process.execPath, [childScript], { deadlineMs: 60_000 });

    const collected = await collectTree(child, { stdoutBytes: 1_024, stderrBytes: 32 });

    expect(collected.stdout).toBe("中");
    expect(collected.stdoutOversized).toBe(false);
    expect(collected.exit).toEqual({ code: 0, signal: null });
  });

  it("mirrors forced output when a descendant holds the pipes", async () => {
    const dir = directory("dsh-collect-");
    const pidFile = join(dir, "descendant.pid");
    const childScript = script(
      dir,
      "child.cjs",
      `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const descendant = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "inherit" });
descendant.unref();
writeFileSync(process.argv[2], String(descendant.pid));
`,
    );
    const child = launchTree(process.execPath, [childScript, pidFile], { deadlineMs: 60_000 });
    const descendantPid = await recorded(pidFile);
    tracked.push(descendantPid);

    const collected = await collectTree(child, { stdoutBytes: 1_024, stderrBytes: 1_024 });

    expect(collected.forced).toBe(true);
    expect(child.outputForced).toBe(true);
    process.kill(descendantPid, "SIGKILL");
  });
});

describe("shutdownFailure", () => {
  it("fails an escalated kill, a surviving child and a signal death", () => {
    expect(shutdownFailure({ code: null, signal: "SIGKILL", escalated: true, forced: true })).toContain("SIGKILL was required");
    expect(shutdownFailure({ code: null, signal: null, escalated: true, forced: true })).toContain("did not exit");
    expect(shutdownFailure({ code: 0, signal: null, escalated: false, forced: true })).toContain("before EOF");
    expect(shutdownFailure({ code: null, signal: "SIGTERM", escalated: false, forced: false })).toContain("signal SIGTERM");
    expect(shutdownFailure({ code: 2, signal: null, escalated: false, forced: false })).toContain("exited 2");
    expect(shutdownFailure({ code: 0, signal: null, escalated: false, forced: false })).toBeNull();
  });
});
