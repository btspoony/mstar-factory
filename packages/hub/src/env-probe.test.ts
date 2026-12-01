import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MINIMUMS,
  launchOptionsFor,
  minimalEnvFor,
  probeEnvironment,
  probeEnvironmentAsync,
  whereVerdict,
  type CommandExists,
  type ProbeReport,
} from "./env-probe.js";

/** A runner that answers per command and throws `ENOENT` for anything unknown. */
function runner(answers: Record<string, string>) {
  const seen: { command: string; args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
  const run = (command: string, args: readonly string[], env: NodeJS.ProcessEnv): string => {
    seen.push({ command, args, env });
    const stdout = answers[command];
    if (stdout === undefined) throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
    return stdout;
  };
  return { run, seen };
}

const ALL_PRESENT = {
  node: "v24.22.3\n",
  pnpm: "12.21.0\n",
  hc: "hc 0.1.22\n",
  dsh: "0.2.2-rc.5\n",
};

function probe(report: ProbeReport, id: string) {
  const found = report.probes.find((entry) => entry.id === id);
  if (found === undefined) throw new Error(`no probe ${id}`);
  return found;
}

/** A private PATH holding one executable; disposed once the body returns, even when it throws. */
async function withTool<T>(
  name: string,
  script: string,
  body: (dir: string) => Promise<T> | T,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), `mstar-probe-${name}-`));
  try {
    await writeFile(join(dir, name), script);
    await chmod(join(dir, name), 0o755);
    return await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * A `dsh` that ignores SIGTERM and outlives the 3 s deadline, yet stops on its own after 8 s: only
 * SIGKILL ends it at the deadline, and a graceful-only kill still fails a bounded test instead of
 * pinning the worker. `exec` makes the sleep the child itself, so a kill leaves no orphan.
 */
const STALLED_DSH = "#!/bin/sh\ntrap '' TERM\nexec /bin/sleep 8\n";

/**
 * A `pnpm` that prints `firstLine` then floods stdout past Node's 1 MiB capture cap and exits:
 * the cap, not the deadline, ends the capture.
 */
function flooding(firstLine: string): string {
  return `#!/bin/sh\nprintf '${firstLine}'\ni=0\nwhile [ $i -lt 40000 ]; do printf '%064d\\n' 0; i=$((i+1)); done\n`;
}

describe("probeEnvironment", () => {
  it("passes node, pnpm and hc and reports dsh without a verdict", () => {
    const { run } = runner(ALL_PRESENT);
    const report = probeEnvironment(run, { PATH: "/usr/bin" });

    expect(report.ok).toBe(true);
    expect(report.probes.map((entry) => entry.id)).toEqual(["node", "pnpm", "hc", "dsh"]);
    expect(probe(report, "node")).toEqual({
      id: "node",
      status: "pass",
      version: "24.22.3",
      found: true,
      required: MINIMUMS.node,
    });
    expect(probe(report, "hc")).toEqual({
      id: "hc",
      status: "pass",
      version: "0.1.22",
      found: true,
      required: MINIMUMS.hc,
    });
    expect(probe(report, "dsh")).toEqual({
      id: "dsh",
      status: "reported",
      version: "0.2.2-rc.5",
      found: true,
      required: null,
    });
  });

  it("runs every command with `--version` and the caller's environment", () => {
    const env = { PATH: "/somewhere" };
    const { run, seen } = runner(ALL_PRESENT);
    probeEnvironment(run, env);

    expect(seen.map((call) => call.command)).toEqual(["node", "pnpm", "hc", "dsh"]);
    expect(seen.every((call) => call.args.length === 1 && call.args[0] === "--version")).toBe(true);
    expect(seen.every((call) => call.env === env)).toBe(true);
  });

  it("fails a missing binary with NOT_FOUND and still reports all four", () => {
    const { run } = runner({ node: "v24.22.3\n", pnpm: "12.21.0\n", dsh: "0.2.2-rc.5\n" });
    const report = probeEnvironment(run, { PATH: "/usr/bin" });

    expect(report.ok).toBe(false);
    expect(report.probes).toHaveLength(4);
    expect(probe(report, "hc")).toEqual({
      id: "hc",
      status: "fail",
      version: null,
      found: false,
      required: MINIMUMS.hc,
      reason: {
        code: "NOT_FOUND",
        message: `hc not found on PATH; >= ${MINIMUMS.hc} required`,
      },
    });
    expect(probe(report, "dsh").status).toBe("reported");
  });

  it("fails a version below the minimum with VERSION_TOO_LOW", () => {
    const { run } = runner({ ...ALL_PRESENT, node: "v24.22.2\n" });
    const report = probeEnvironment(run, {});

    expect(report.ok).toBe(false);
    expect(probe(report, "node").status).toBe("fail");
    expect(probe(report, "node").version).toBe("24.22.2");
    expect(probe(report, "node").found).toBe(true);
    expect(probe(report, "node").reason?.code).toBe("VERSION_TOO_LOW");
  });

  it("judges node against the engines range, not a plain floor", () => {
    // `^24.22.3 || >=26.13.1`: 25.x and 26.0–26.13.0 are outside the range.
    for (const [version, status] of [
      ["24.22.3", "pass"],
      ["24.30.0", "pass"],
      ["25.4.0", "fail"],
      ["26.13.0", "fail"],
      ["26.13.1", "pass"],
      ["27.0.0", "pass"],
    ] as const) {
      const { run } = runner({ ...ALL_PRESENT, node: `v${version}\n` });
      const report = probeEnvironment(run, {});
      expect({ version, status: probe(report, "node").status }).toEqual({ version, status });
    }
  });

  it("names the whole engines range when node is outside it", () => {
    const { run } = runner({ ...ALL_PRESENT, node: "v25.4.0\n" });
    const report = probeEnvironment(run, {});

    expect(probe(report, "node").reason).toEqual({
      code: "VERSION_TOO_LOW",
      message: "node 25.4.0 is outside ^24.22.3 || >=26.13.1",
    });
  });

  it("fails unparsable output without throwing", () => {
    const { run } = runner({ ...ALL_PRESENT, pnpm: "something went wrong\n" });
    const report = probeEnvironment(run, {});

    expect(report.ok).toBe(false);
    expect(probe(report, "pnpm")).toEqual({
      id: "pnpm",
      status: "fail",
      version: null,
      found: true,
      required: MINIMUMS.pnpm,
      reason: {
        code: "VERSION_UNPARSABLE",
        message: `could not read a version from \`pnpm --version\`; >= ${MINIMUMS.pnpm} required`,
      },
    });
  });

  it("keeps a pre-release suffix in version and ignores it for the verdict", () => {
    const { run } = runner({ ...ALL_PRESENT, node: "v24.22.3-rc.1\n" });
    const report = probeEnvironment(run, {});

    expect(probe(report, "node").status).toBe("pass");
    expect(probe(report, "node").version).toBe("24.22.3-rc.1");
  });

  it("fails a timed-out command with TIMEOUT", () => {
    const run = (): string => {
      throw Object.assign(new Error("spawnSync etimedout"), { code: "ETIMEDOUT" });
    };
    const report = probeEnvironment(run, {});

    expect(report.ok).toBe(false);
    expect(probe(report, "hc").reason?.code).toBe("TIMEOUT");
    expect(probe(report, "hc").found).toBe(true);
  });

  it("reports a timed-out dsh as found with its timeout reason, without failing the report", () => {
    const run = (command: string): string => {
      if (command === "dsh") {
        throw Object.assign(new Error("spawnSync etimedout"), { code: "ETIMEDOUT" });
      }
      return ALL_PRESENT[command as keyof typeof ALL_PRESENT];
    };
    const report = probeEnvironment(run, {});

    expect(probe(report, "dsh")).toEqual({
      id: "dsh",
      status: "reported",
      version: null,
      found: true,
      required: null,
      reason: { code: "TIMEOUT", message: "dsh --version did not exit within 3 s" },
    });
    // dsh carries a reason; it still never decides `ok`.
    expect(report.ok).toBe(true);
  });

  it("treats a launch failure other than ENOENT as not found, never as garbage output", () => {
    const run = (command: string): string => {
      if (command === "hc") throw Object.assign(new Error("spawnSync EACCES"), { code: "EACCES" });
      return ALL_PRESENT[command as keyof typeof ALL_PRESENT];
    };
    const report = probeEnvironment(run, {});

    expect(probe(report, "hc")).toEqual({
      id: "hc",
      status: "fail",
      version: null,
      found: false,
      required: MINIMUMS.hc,
      reason: {
        code: "NOT_FOUND",
        message: `hc could not be started (EACCES); >= ${MINIMUMS.hc} required`,
      },
    });
  });

  it("keeps found true for a tool that ran and printed something unusable", () => {
    const { run } = runner({ ...ALL_PRESENT, hc: "no version here\n" });
    const report = probeEnvironment(run, {});

    expect(probe(report, "hc").found).toBe(true);
    expect(probe(report, "hc").reason?.code).toBe("VERSION_UNPARSABLE");
  });

  it("reads a tool that outgrew the capture cap as found, on both runners", async () => {
    // Node reports capture overflow after the tool ran: `ENOBUFS` for `execFileSync`,
    // `ERR_CHILD_PROCESS_STDIO_MAXBUFFER` for `execFile`. Both are string codes, so a tool that
    // printed its version before the cap is not a failed start.
    await withTool("hc", flooding(`hc ${MINIMUMS.hc}\n`), async (dir) => {
      const sync = probeEnvironment(undefined, { PATH: dir });
      const asyncReport = await probeEnvironmentAsync(undefined, { PATH: dir });

      for (const report of [sync, asyncReport]) {
        expect(probe(report, "hc")).toEqual({
          id: "hc",
          status: "pass",
          version: MINIMUMS.hc,
          found: true,
          required: MINIMUMS.hc,
        });
      }
    });
  });

  it("fails a tool whose overflowed output holds no version, as ran rather than not started", async () => {
    await withTool("pnpm", flooding(""), async (dir) => {
      const sync = probeEnvironment(undefined, { PATH: dir });
      const asyncReport = await probeEnvironmentAsync(undefined, { PATH: dir });

      for (const report of [sync, asyncReport]) {
        expect(probe(report, "pnpm").found).toBe(true);
        expect(probe(report, "pnpm").reason?.code).toBe("VERSION_UNPARSABLE");
      }
    });
  });

  // Two adapters, one 3 s capture deadline each: the default 5 s would cut the second one short.
  it("reads a left-open output pipe as the tool's own exit, on both runners", { timeout: 20_000 }, async () => {
    // A wrapper prints its version, exits 0, and leaves a helper holding stdout. `execFileSync`
    // reports `ETIMEDOUT` for the expired capture deadline while `execFile` reports success; both
    // recorded the tool's exit, so both must consume the version it printed.
    await withTool("dsh", "#!/bin/sh\n/bin/sleep 4 &\necho 0.2.2\nexit 0\n", async (dir) => {
      const syncProbe = probe(probeEnvironment(undefined, { PATH: dir }), "dsh");
      const asyncProbe = probe(await probeEnvironmentAsync(undefined, { PATH: dir }), "dsh");

      expect(syncProbe).toEqual({
        id: "dsh",
        status: "reported",
        version: "0.2.2",
        found: true,
        required: null,
      });
      expect(asyncProbe).toEqual(syncProbe);
    });
  });

  it("gives an unavailable dsh its applicable reason", () => {
    const missing = probeEnvironment(runner({ ...ALL_PRESENT, dsh: "0.2.2-rc.5\n" }).run, {});
    expect(probe(missing, "dsh").reason).toBeUndefined();

    const notFoundReport = probeEnvironment(undefined, { PATH: "/nonexistent-mstar-probe" });
    expect(probe(notFoundReport, "dsh").reason?.code).toBe("NOT_FOUND");

    const unparsableReport = probeEnvironment(runner({ ...ALL_PRESENT, dsh: "???\n" }).run, {});
    expect(probe(unparsableReport, "dsh").reason?.code).toBe("VERSION_UNPARSABLE");
  });

  it("forwards the Windows start-up variables on win32", () => {
    // A child without SystemRoot cannot start, and the .cmd shims need ComSpec/PATHEXT.
    const source: NodeJS.ProcessEnv = {
      PATH: "C:\\bin",
      HOME: "C:\\Users\\x",
      TMPDIR: "C:\\Temp",
      SystemRoot: "C:\\Windows",
      windir: "C:\\Windows",
      ComSpec: "C:\\Windows\\system32\\cmd.exe",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      TEMP: "C:\\Temp",
      TMP: "C:\\Temp",
      MSTAR_HUB_TOKEN: "secret",
    };

    expect(minimalEnvFor("win32", source)).toEqual({
      PATH: "C:\\bin",
      HOME: "C:\\Users\\x",
      TMPDIR: "C:\\Temp",
      SystemRoot: "C:\\Windows",
      windir: "C:\\Windows",
      ComSpec: "C:\\Windows\\system32\\cmd.exe",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      TEMP: "C:\\Temp",
      TMP: "C:\\Temp",
    });
  });

  it("keeps the POSIX allowlist unchanged off win32", () => {
    const source: NodeJS.ProcessEnv = {
      PATH: "/bin",
      HOME: "/home/x",
      TMPDIR: "/tmp",
      SystemRoot: "C:\\Windows",
      ComSpec: "C:\\Windows\\system32\\cmd.exe",
      PATHEXT: ".EXE",
      MSTAR_HUB_TOKEN: "secret",
    };

    expect(minimalEnvFor("linux", source)).toEqual({
      PATH: "/bin",
      HOME: "/home/x",
      TMPDIR: "/tmp",
    });
  });

  it("spawns through a shell on win32 only, so a `.cmd`/`.bat` tool can start", () => {
    // `execFile` cannot exec a `.cmd`/`.bat`; the pnpm/hc/dsh shims must reach cmd.exe to run.
    const env = { PATH: "C:\\bin" };

    expect(launchOptionsFor("win32", env)).toMatchObject({ env, shell: true });
    // Off win32 a shell would change what `execFile` means, so the direct path stays.
    expect(launchOptionsFor("darwin", env).shell).toBe(false);
    expect(launchOptionsFor("linux", env).shell).toBe(false);
  });

  it("hands the child only a minimal environment by default", () => {
    // Copy each env as the runner sees it: the probe hands every call the same object.
    const seen: NodeJS.ProcessEnv[] = [];
    const run = (command: string, _args: readonly string[], env: NodeJS.ProcessEnv): string => {
      seen.push({ ...env });
      return ALL_PRESENT[command as keyof typeof ALL_PRESENT] ?? "";
    };

    const before = process.env["MSTAR_PROBE_SECRET"];
    process.env["MSTAR_PROBE_SECRET"] = "do-not-inherit";
    try {
      probeEnvironment(run);
    } finally {
      if (before === undefined) delete process.env["MSTAR_PROBE_SECRET"];
      else process.env["MSTAR_PROBE_SECRET"] = before;
    }

    expect(seen).toHaveLength(4);
    for (const env of seen) {
      expect(env["MSTAR_PROBE_SECRET"]).toBeUndefined();
      expect(env["PATH"]).toBe(process.env["PATH"]);
    }
  });

  it("reports the same verdicts when the runner answers asynchronously", async () => {
    const { run, seen } = runner(ALL_PRESENT);
    const report = await probeEnvironmentAsync(async (command, args, env) => run(command, args, env), {
      PATH: "/usr/bin",
    });

    expect(report.ok).toBe(true);
    expect(seen.map((call) => call.command)).toEqual(["node", "pnpm", "hc", "dsh"]);
    expect(probe(report, "node").version).toBe("24.22.3");
  });

  it("keeps the event loop running while the real runner waits on a stalled tool", async () => {
    // PATH is only this directory, so the three judged tools fail fast and `dsh` outlives its
    // timeout: the probe spends ~3 s waiting on a child process instead of on the loop.
    await withTool("dsh", STALLED_DSH, async (dir) => {
      let ticks = 0;
      const ticker = setInterval(() => {
        ticks += 1;
      }, 50);
      try {
        const report = await probeEnvironmentAsync(undefined, { PATH: dir });

        expect(probe(report, "dsh").reason?.code).toBe("TIMEOUT");
        expect(probe(report, "node").reason?.code).toBe("NOT_FOUND");
      } finally {
        clearInterval(ticker);
      }
      // ~60 ticks fit in the 3 s the stall lasted; a blocking runner would give none.
      expect(ticks).toBeGreaterThan(10);
    });
  });

  // A regression to a graceful-only kill returns at the fixture's own 8 s, so the elapsed
  // assertion reports it; this timeout only keeps that failure inside one test verdict.
  it("bounds the sync runner on a child that ignores SIGTERM", { timeout: 20_000 }, () => {
    // The CLI's shipped path: `execFileSync` must return at its deadline, not when the child
    // finally cooperates. The fixture ignores SIGTERM, so only SIGKILL ends it.
    return withTool("dsh", STALLED_DSH, (dir) => {
      const started = Date.now();
      const report = probeEnvironment(undefined, { PATH: dir });
      const elapsed = Date.now() - started;

      expect(probe(report, "dsh").reason?.code).toBe("TIMEOUT");
      expect(probe(report, "dsh").found).toBe(true);
      expect(report.probes).toHaveLength(4);
      // The 3 s deadline plus process teardown; nowhere near the fixture's own 8 s.
      expect(elapsed).toBeLessThan(6_000);
    });
  });

  it("tells a win32 missing tool from an unparsable one through the existence check", async () => {
    // Through cmd.exe a missing tool exits 1 with empty stdout instead of failing the spawn, so
    // the capture alone reads it as a tool that ran and printed nothing.
    const cmdExeMiss = (): string => {
      throw Object.assign(new Error("Command failed: cmd.exe /d /s /c hc --version"), {
        code: 1,
        status: 1,
        stdout: "",
      });
    };
    expect(probe(probeEnvironment(cmdExeMiss, {}, null), "hc").reason?.code).toBe(
      "VERSION_UNPARSABLE",
    );

    const missing: CommandExists = (command) => command !== "hc";
    const present: CommandExists = () => true;
    const unknown: CommandExists = () => null;
    const answer = (command: string): string =>
      command === "hc" ? cmdExeMiss() : (ALL_PRESENT[command as keyof typeof ALL_PRESENT] ?? "");

    const syncMiss = probeEnvironment(answer, {}, missing);
    expect(probe(syncMiss, "hc")).toEqual({
      id: "hc",
      status: "fail",
      version: null,
      found: false,
      required: MINIMUMS.hc,
      reason: { code: "NOT_FOUND", message: `hc not found on PATH; >= ${MINIMUMS.hc} required` },
    });
    // A present tool still goes to the capture and is judged on what it printed.
    expect(probe(probeEnvironment(answer, {}, present), "hc").reason?.code).toBe(
      "VERSION_UNPARSABLE",
    );
    expect(probe(probeEnvironment(() => "hc 0.1.22\n", {}, present), "hc").status).toBe("pass");
    // An existence check that could not run leaves the verdict to the capture.
    expect(probe(probeEnvironment(answer, {}, unknown), "hc").reason?.code).toBe(
      "VERSION_UNPARSABLE",
    );

    const asyncMiss = await probeEnvironmentAsync(
      async (command) => answer(command),
      {},
      async (command, env) => missing(command, env),
    );
    expect(probe(asyncMiss, "hc")).toEqual(probe(syncMiss, "hc"));
    expect(
      probe(await probeEnvironmentAsync(async () => "hc 0.1.22\n", {}, async () => true), "hc")
        .status,
    ).toBe("pass");
  });

  it("reads only where's exit 1 as absent and leaves every other failure indeterminate", () => {
    // `execFileSync` carries where's exit status on `status`; `execFile` on a numeric `code`.
    const exited = (status: number): Error =>
      Object.assign(new Error("Command failed: where hc"), { status });
    const asyncExited = (code: number): Error =>
      Object.assign(new Error("Command failed: where hc"), { code, killed: false });

    expect(whereVerdict(exited(1))).toBe(false);
    expect(whereVerdict(asyncExited(1))).toBe(false);
    // Exit 2 is `where` reporting its own error, not "no match" — the capture must decide.
    expect(whereVerdict(exited(2))).toBeNull();
    expect(whereVerdict(asyncExited(2))).toBeNull();
    // A `where` that never started has no exit status: a string `code` is a spawn errno.
    expect(whereVerdict(Object.assign(new Error("spawn where ENOENT"), { code: "ENOENT" }))).toBeNull();
    expect(whereVerdict(new Error("spawn where"))).toBeNull();

    // Through the probe, an indeterminate answer keeps the capture's own verdict instead of
    // inventing NOT_FOUND for a tool that may well be installed.
    const cmdExeMiss = (): string => {
      throw Object.assign(new Error("Command failed: cmd.exe /d /s /c hc --version"), {
        code: 1,
        status: 1,
        stdout: "",
      });
    };
    const answer = (command: string): string =>
      command === "hc" ? cmdExeMiss() : (ALL_PRESENT[command as keyof typeof ALL_PRESENT] ?? "");
    const notFound: CommandExists = () => false;
    const indeterminate: CommandExists = () => whereVerdict(exited(2));

    expect(probe(probeEnvironment(answer, {}, notFound), "hc").reason?.code).toBe("NOT_FOUND");
    expect(probe(probeEnvironment(answer, {}, indeterminate), "hc").reason?.code).toBe(
      "VERSION_UNPARSABLE",
    );
  });

  it("reads an asynchronous rejection the same way as a synchronous one", async () => {
    const report = await probeEnvironmentAsync(async (command) => {
      if (command === "hc") {
        throw Object.assign(new Error("spawn hc ENOENT"), { code: "ENOENT" });
      }
      if (command === "dsh") {
        // `execFile` reports a timeout as a killed child, not as `ETIMEDOUT`.
        throw Object.assign(new Error("spawn dsh"), { code: null, killed: true, signal: "SIGKILL" });
      }
      return ALL_PRESENT[command as keyof typeof ALL_PRESENT];
    }, {});

    expect(report.ok).toBe(false);
    expect(probe(report, "hc").reason?.code).toBe("NOT_FOUND");
    expect(probe(report, "hc").found).toBe(false);
    expect(probe(report, "dsh").found).toBe(true);
    expect(probe(report, "dsh").reason?.code).toBe("TIMEOUT");
  });

  it("does not read a plain SIGTERM exit as a timeout", async () => {
    // Killed by someone else's signal, but the child printed a version first: it ran and passed.
    const report = await probeEnvironmentAsync(async (command) => {
      if (command === "hc") {
        throw Object.assign(new Error("killed"), {
          code: null,
          killed: false,
          signal: "SIGTERM",
          stdout: "hc 0.1.22\n",
        });
      }
      return ALL_PRESENT[command as keyof typeof ALL_PRESENT];
    }, {});

    expect(probe(report, "hc").status).toBe("pass");
    expect(probe(report, "hc").version).toBe("0.1.22");
  });

  it("finds nothing when PATH is empty, yet returns four entries", () => {
    // The real runner and a PATH with no tools: every judged probe is a NOT_FOUND fail.
    const report = probeEnvironment(undefined, { PATH: "/nonexistent-mstar-probe" });

    expect(report.probes.map((entry) => entry.id)).toEqual(["node", "pnpm", "hc", "dsh"]);
    expect(report.probes.every((entry) => entry.found === false)).toBe(true);
    expect(report.ok).toBe(false);
    expect(probe(report, "dsh")).toEqual({
      id: "dsh",
      status: "reported",
      version: null,
      found: false,
      required: null,
      reason: { code: "NOT_FOUND", message: "dsh not found on PATH" },
    });
    for (const id of ["node", "pnpm", "hc"] as const) {
      expect(probe(report, id).reason?.code).toBe("NOT_FOUND");
    }
  });
});
