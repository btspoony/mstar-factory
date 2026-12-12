import { afterEach, describe, expect, it, vi } from "vitest";

const ATTEMPT = "a1-cycle-1";
const RUNTIME = "0123456789abcdef0123456789abcdef";

interface Harness {
  readonly calls: string[];
  readonly reports: string[];
  readonly exits: number[];
  readonly ctx: Record<string, unknown>;
}

interface PluginModule {
  readonly apply: (ctx: unknown) => void;
  readonly internals: { stdout: { write(text: string, done: () => void): void } };
}

/** A fresh module per case: the plug-in keeps one process-wide answer flag, so a static import
 * cannot exercise more than one process's construction. */
async function load(): Promise<PluginModule> {
  vi.resetModules();
  return (await import("./factory-official-plugin/index.js")) as PluginModule;
}

function harness(profile: () => Promise<unknown>): Harness {
  const calls: string[] = [];
  const reports: string[] = [];
  const exits: number[] = [];
  const ctx = {
    deepseekAccount: {
      getProfile: async () => {
        calls.push("getProfile");
        return profile();
      },
      // Both would be a second account query; the construction forbids them.
      getState: async () => {
        calls.push("getState");
        throw new Error("getState must not run");
      },
      watch: () => {
        calls.push("watch");
        throw new Error("watch must not run");
      },
    },
    get: (name: string) => (name === "appExit" ? (code: number) => exits.push(code) : undefined),
  };
  return { calls, reports, exits, ctx };
}

async function run(profile: () => Promise<unknown>): Promise<Harness> {
  const plugin = await load();
  const made = harness(profile);
  plugin.internals.stdout = {
    write(text: string, done: () => void) {
      made.reports.push(text);
      done();
    },
  };
  plugin.apply(made.ctx);
  await vi.waitFor(() => expect(made.exits).toHaveLength(1));
  return made;
}

afterEach(() => {
  delete process.env["MSTAR_BRAIN_ATTEMPT"];
  delete process.env["MSTAR_BRAIN_RUNTIME"];
});

describe("the official Factory DSH brain-check plug-in", () => {
  it("makes exactly one getProfile call and reports a ready account", async () => {
    process.env["MSTAR_BRAIN_ATTEMPT"] = ATTEMPT;
    process.env["MSTAR_BRAIN_RUNTIME"] = RUNTIME;
    const made = await run(async () => ({ status: "ready", value: { id: "x", name: "x", contact: null } }));
    expect(made.calls).toEqual(["getProfile"]);
    expect(made.exits).toEqual([0]);
    expect(made.reports).toHaveLength(1);
    const report = JSON.parse(made.reports[0]!.slice("__MSTAR_BRAIN__ ".length));
    expect(report).toMatchObject({
      attempt: ATTEMPT,
      runtimeId: RUNTIME,
      profile: "factory-brain",
      plugin: "@mstar-factory/dsh-brain-check",
      pluginVersion: "0.1.0",
      processes: 1,
      getProfileCalls: 1,
      prefetched: false,
      status: "verified",
      code: null,
    });
  });

  it("reports a missing grant as unauthenticated connectivity only", async () => {
    process.env["MSTAR_BRAIN_ATTEMPT"] = ATTEMPT;
    process.env["MSTAR_BRAIN_RUNTIME"] = RUNTIME;
    const made = await run(async () => null);
    expect(made.calls).toEqual(["getProfile"]);
    expect(made.exits).toEqual([0]);
    expect(JSON.parse(made.reports[0]!.slice("__MSTAR_BRAIN__ ".length)).status).toBe("unauthenticated");
  });

  it("keeps a failed query unverified and never retries it", async () => {
    process.env["MSTAR_BRAIN_ATTEMPT"] = ATTEMPT;
    process.env["MSTAR_BRAIN_RUNTIME"] = RUNTIME;
    const made = await run(async () => ({ status: "failed" }));
    expect(made.calls).toEqual(["getProfile"]);
    expect(made.exits).toEqual([1]);
    expect(JSON.parse(made.reports[0]!.slice("__MSTAR_BRAIN__ ".length)).status).toBe("unverified");
  });

  it("refuses to answer for a missing correlation environment", async () => {
    const made = await run(async () => ({ status: "ready", value: {} }));
    expect(made.calls).toEqual([]);
    expect(made.exits).toEqual([1]);
    const report = JSON.parse(made.reports[0]!.slice("__MSTAR_BRAIN__ ".length));
    expect(report.code).toBe("ACCOUNT_ROUTE_MALFORMED");
    expect(report.getProfileCalls).toBe(0);
  });

  it("accepts one call even when apply runs twice", async () => {
    process.env["MSTAR_BRAIN_ATTEMPT"] = ATTEMPT;
    process.env["MSTAR_BRAIN_RUNTIME"] = RUNTIME;
    const plugin = await load();
    const made = harness(async () => null);
    plugin.internals.stdout = { write: (text, done) => (made.reports.push(text), done()) };
    plugin.apply(made.ctx);
    plugin.apply(made.ctx);
    await vi.waitFor(() => expect(made.exits).toHaveLength(1));
    expect(made.calls).toEqual(["getProfile"]);
  });
});
