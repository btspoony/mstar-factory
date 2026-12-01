import { describe, expect, it } from "vitest";
import { MINIMUMS, probeEnvironment, type ProbeReport } from "./env-probe.js";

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

  it("reports a timed-out dsh as found with its timeout reason", () => {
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
    });
    for (const id of ["node", "pnpm", "hc"] as const) {
      expect(probe(report, id).reason?.code).toBe("NOT_FOUND");
    }
  });
});
