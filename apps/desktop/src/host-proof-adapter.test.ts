import { expect, test } from "nsh/test";
import { createDshBrainAdapter } from "./dsh-brain";
import { createHostProofRunner, type HostProofTransport } from "./host-proof";
import { createHostProofTransport, type RuntimeProbeBridge } from "./host-proof-adapter";

const RUNTIME = "0123456789abcdef0123456789abcdef";
const OTHER = "fedcba9876543210fedcba9876543210";

interface Calls {
  readonly environment: string[];
  readonly dsh: { attempt: string; runtimeId: string }[];
  readonly account: { attempt: string; runtimeId: string }[];
  readonly cancel: string[];
}

interface Answers {
  readonly environment?: (attempt: string) => unknown;
  readonly dsh?: (attempt: string, runtimeId: string) => unknown;
  readonly account?: (attempt: string, runtimeId: string) => unknown;
}

function bridge(answers: Answers): { bridge: RuntimeProbeBridge; calls: Calls } {
  const calls: Calls = { environment: [], dsh: [], account: [], cancel: [] };
  return {
    calls,
    bridge: {
      environmentCheck: async (attempt) => {
        calls.environment.push(attempt);
        return JSON.stringify(answers.environment?.(attempt) ?? {});
      },
      dshCheck: async (attempt, runtimeId) => {
        calls.dsh.push({ attempt, runtimeId });
        return JSON.stringify(answers.dsh?.(attempt, runtimeId) ?? {});
      },
      accountCheck: async (attempt, runtimeId) => {
        calls.account.push({ attempt, runtimeId });
        return JSON.stringify(
          answers.account?.(attempt, runtimeId) ?? {
            attempt,
            runtimeId,
            profile: "factory-brain",
            plugin: "@mstar-factory/dsh-brain-check",
            pluginVersion: "0.1.0",
            processes: 1,
            getProfileCalls: 1,
            prefetched: false,
            status: "unauthenticated",
            code: null,
          },
        );
      },
      cancel: async (attempt) => {
        calls.cancel.push(attempt);
        return JSON.stringify({ status: "cancelled" });
      },
    },
  };
}

function probe(answers: Answers, brainAnswer?: (request: { attempt: string; runtimeId: string }) => unknown) {
  const made = bridge(answers);
  const brain = createDshBrainAdapter(async (request) =>
    brainAnswer === undefined
      ? made.bridge.accountCheck(request.attempt, request.runtimeId)
      : JSON.stringify(brainAnswer(request)),
  );
  return { ...made, transport: createHostProofTransport({ bridge: made.bridge, brain }) };
}

const envelopes = (transport: HostProofTransport, cycleId = "cycle-1") =>
  createHostProofRunner(transport, { cycleId });

test("binds one discovered runtime to the check that consumes it", async () => {
  const { transport, calls } = probe({
    environment: (attempt) => ({
      status: "found",
      code: null,
      reason: "discovery only",
      attempt,
      runtimeId: RUNTIME,
      shell: "zsh",
      tools: { node: "found", dsh: "found" },
      nodeVersion: "v24.23.0",
    }),
  });
  const settlement = await envelopes(transport).run({ check: "node" });
  expect(settlement.published).toBe(true);
  if (settlement.published) {
    expect(settlement.envelope.outcome).toBe("verified");
    expect(settlement.envelope.payload).toEqual({
      runtimeId: RUNTIME,
      nodeVersion: "v24.23.0",
      shell: "zsh",
      tools: { node: "found", dsh: "found" },
    });
  }
  expect(calls.environment).toEqual(["n1-cycle-1"]);
});

test("a discovered node without its own version is not a verified node", async () => {
  for (const nodeVersion of [undefined, "", "node 24.23.0", "24.x"]) {
    const unversioned = probe({
      environment: (attempt) => ({
        status: "found",
        attempt,
        runtimeId: RUNTIME,
        shell: "zsh",
        tools: { node: "found", dsh: "found" },
        ...(nodeVersion === undefined ? {} : { nodeVersion }),
      }),
    });
    const settlement = await envelopes(unversioned.transport).run({ check: "node" });
    expect(settlement.published && settlement.envelope.outcome).toBe("unverified");
    expect(settlement.published && settlement.envelope.code).toBe("MALFORMED_RESPONSE");
  }
});

test("keeps a conclusive absence missing and an unreadable answer unverified", async () => {
  const missing = probe({
    environment: (attempt) => ({ status: "missing", code: "MISSING_TOOL", attempt }),
  });
  const absent = await envelopes(missing.transport).run({ check: "node" });
  expect(absent.published).toBe(true);
  if (absent.published) {
    expect(absent.envelope.outcome).toBe("missing");
    expect(absent.envelope.code).toBe("MISSING_TOOL");
  }

  const broken = probe({ environment: (attempt) => ({ status: "unverified", code: "PATH_UNTRUSTED", attempt }) });
  const unreadable = await envelopes(broken.transport).run({ check: "node" });
  expect(unreadable.published).toBe(true);
  if (unreadable.published) {
    expect(unreadable.envelope.outcome).toBe("unverified");
    expect(unreadable.envelope.code).toBe("HOST_PATH_UNAVAILABLE");
  }
});

test("keeps a lone discovered node's own version in the missing answer", async () => {
  const missing = (toolAnswers: Record<string, string>, nodeVersion?: string) =>
    probe({
      environment: (attempt) => ({
        status: "missing",
        code: "MISSING_TOOL",
        attempt,
        tools: toolAnswers,
        ...(nodeVersion === undefined ? {} : { nodeVersion }),
      }),
    });

  const lone = await envelopes(missing({ node: "found", dsh: "missing" }, "v24.23.0").transport).run({ check: "node" });
  expect(lone.published && lone.envelope.outcome).toBe("missing");
  if (lone.published) {
    expect(lone.envelope.payload).toMatchObject({
      nodeFound: true,
      dshFound: false,
      nodeVersion: "v24.23.0",
      tools: { node: "found", dsh: "missing" },
    });
    expect((lone.envelope.payload as Record<string, unknown>)["runtimeId"]).toBeUndefined();
  }

  const malformed = await envelopes(missing({ node: "found", dsh: "missing" }, "node v24.23.0").transport).run({
    check: "node",
  });
  expect(malformed.published).toBe(true);
  if (malformed.published) {
    expect((malformed.envelope.payload as Record<string, unknown>)["nodeVersion"]).toBeUndefined();
  }

  // A version the search did not attribute to a found node is not evidence.
  const unattributed = await envelopes(missing({ node: "missing", dsh: "found" }, "v24.23.0").transport).run({
    check: "node",
  });
  expect(unattributed.published).toBe(true);
  if (unattributed.published) {
    expect((unattributed.envelope.payload as Record<string, unknown>)["nodeVersion"]).toBeUndefined();
  }
});

test("separates a version mismatch from a composition mismatch", async () => {
  for (const code of ["NODE_VERSION_MISMATCH", "DSH_VERSION_MISMATCH"]) {
    const version = probe({
      dsh: (attempt, runtimeId) => ({ status: "incompatible", code, attempt, runtimeId }),
    });
    const older = await envelopes(version.transport).run({ check: "dsh", runtimeId: RUNTIME });
    expect(older.published && older.envelope.code).toBe("VERSION_MISMATCH");
  }

  for (const code of ["COMPOSITION_MISMATCH", "PLUGIN_MISMATCH"]) {
    const composition = probe({
      dsh: (attempt, runtimeId) => ({ status: "incompatible", code, attempt, runtimeId }),
    });
    const wider = await envelopes(composition.transport).run({ check: "dsh", runtimeId: RUNTIME });
    expect(wider.published && wider.envelope.code).toBe("COMPOSITION_MISMATCH");
  }
});

test("the three stages of one cycle never share a native attempt token", async () => {
  const { transport, calls } = probe({});
  // One controller per stage, each numbering its own attempts from one.
  await createHostProofRunner(transport, { cycleId: "cycle-1" }).run({ check: "node" });
  await createHostProofRunner(transport, { cycleId: "cycle-1" }).run({ check: "dsh", runtimeId: RUNTIME });
  await createHostProofRunner(transport, { cycleId: "cycle-1" }).run({ check: "account", runtimeId: RUNTIME });
  expect(calls.environment).toEqual(["n1-cycle-1"]);
  expect(calls.dsh.map((call) => call.attempt)).toEqual(["d1-cycle-1"]);
  expect(calls.account.map((call) => call.attempt)).toEqual(["a1-cycle-1"]);
});

test("stopping the DSH attempt cancels its own token and never the node attempt", async () => {
  const seen: string[] = [];
  const node = { status: "found", runtimeId: RUNTIME, nodeVersion: "v24.23.0", shell: "zsh", tools: { node: "found", dsh: "found" } };
  const hanging: RuntimeProbeBridge = {
    environmentCheck: async (attempt) => {
      seen.push(`node:${attempt}`);
      return JSON.stringify({ ...node, attempt });
    },
    dshCheck: (attempt) => {
      seen.push(`dsh:${attempt}`);
      return new Promise<string>(() => {});
    },
    accountCheck: async (attempt) => {
      seen.push(`account:${attempt}`);
      return JSON.stringify({ attempt, status: "unauthenticated", code: null });
    },
    cancel: async (attempt) => {
      seen.push(`cancel:${attempt}`);
      return JSON.stringify({ status: "cancelled" });
    },
  };
  const transport = createHostProofTransport({ bridge: hanging, brain: createDshBrainAdapter(async () => "{}") });
  const nodeRunner = createHostProofRunner(transport, { cycleId: "cycle-1" });
  const dshRunner = createHostProofRunner(transport, { cycleId: "cycle-1" });
  await nodeRunner.run({ check: "node" });
  const pending = dshRunner.run({ check: "dsh", runtimeId: RUNTIME });
  for (let tick = 0; tick < 8; tick += 1) await Promise.resolve();
  dshRunner.stop();
  await pending;
  expect(seen).toContain("node:n1-cycle-1");
  expect(seen).toContain("dsh:d1-cycle-1");
  expect(seen.filter((entry) => entry.startsWith("cancel:"))).toEqual(["cancel:d1-cycle-1"]);
});

test("an unprepared target stays distinct from an unsafe one", async () => {
  const cases = [
    { native: "FOREMAN_TARGET_MISSING", code: "PROFILE_MISSING" },
    { native: "FOREMAN_TARGET_UNSAFE", code: "PROFILE_UNSAFE" },
  ] as const;
  for (const candidate of cases) {
    const refused = probe({
      dsh: (attempt, runtimeId) => ({ status: "unverified", code: candidate.native, attempt, runtimeId }),
    });
    const settlement = await envelopes(refused.transport).run({ check: "dsh", runtimeId: RUNTIME });
    expect(settlement.published && settlement.envelope.outcome).toBe("incompatible");
    expect(settlement.published && settlement.envelope.code).toBe(candidate.code);
  }
});

test("refuses a check name outside the allowlist instead of running the account query", async () => {
  const { transport, calls } = probe({});
  const refused = await envelopes(transport).run({ check: "root" as unknown as "account" });
  expect(refused.published && refused.envelope.outcome).toBe("unverified");
  expect(refused.published && refused.envelope.code).toBe("MALFORMED_RESPONSE");
  expect(calls.account).toEqual([]);
  expect(calls.dsh).toEqual([]);
  expect(calls.environment).toEqual([]);
});

test("keeps every native account refusal distinguishable", async () => {
  const cases: { native: string; outcome: string; code: string }[] = [
    { native: "RUNTIME_STALE", outcome: "unverified", code: "HOST_PATH_UNAVAILABLE" },
    { native: "NODE_VERSION_MISMATCH", outcome: "unverified", code: "HOST_PATH_UNAVAILABLE" },
    { native: "DSH_VERSION_MISMATCH", outcome: "unverified", code: "HOST_PATH_UNAVAILABLE" },
    { native: "CANDIDATE_UNRESOLVED", outcome: "incompatible", code: "PROFILE_MISMATCH" },
    { native: "CANDIDATE_UNSAFE", outcome: "incompatible", code: "PROFILE_MISMATCH" },
    { native: "FOREMAN_TARGET_MISSING", outcome: "incompatible", code: "PROFILE_MISMATCH" },
    { native: "FOREMAN_TARGET_UNSAFE", outcome: "incompatible", code: "PROFILE_MISMATCH" },
    { native: "COMPOSITION_MISMATCH", outcome: "incompatible", code: "PROFILE_MISMATCH" },
    { native: "PLUGIN_MISMATCH", outcome: "incompatible", code: "PROFILE_MISMATCH" },
    { native: "TIMEOUT", outcome: "unverified", code: "HOST_PATH_UNAVAILABLE" },
    { native: "ACCOUNT_QUERY_FAILED", outcome: "unverified", code: "HOST_PATH_UNAVAILABLE" },
  ];
  for (const candidate of cases) {
    const refused = probe({
      account: (attempt, runtimeId) => ({ status: "unverified", code: candidate.native, attempt, runtimeId }),
    });
    const settlement = await envelopes(refused.transport).run({ check: "account", runtimeId: RUNTIME });
    expect(settlement.published).toBe(true);
    if (settlement.published) {
      expect(`${candidate.native}:${settlement.envelope.outcome}`).toBe(`${candidate.native}:${candidate.outcome}`);
      expect(`${candidate.native}:${settlement.envelope.code}`).toBe(`${candidate.native}:${candidate.code}`);
    }
  }
});

test("refuses a report for another runtime or attempt", async () => {
  const substituted = probe({}, (request) => ({
    attempt: request.attempt,
    runtimeId: OTHER,
    profile: "factory-brain",
    plugin: "@mstar-factory/dsh-brain-check",
    pluginVersion: "0.1.0",
    processes: 1,
    getProfileCalls: 1,
    prefetched: false,
    status: "verified",
    code: null,
  }));
  const wrongTarget = await envelopes(substituted.transport).run({ check: "account", runtimeId: RUNTIME });
  expect(wrongTarget.published && wrongTarget.envelope.outcome).toBe("unverified");
  expect(wrongTarget.published && wrongTarget.envelope.code).toBe("MALFORMED_RESPONSE");

  const stale = probe({
    environment: (attempt) => ({
      status: "found",
      attempt,
      runtimeId: RUNTIME,
      shell: "zsh",
      tools: { node: "found", dsh: "found" },
    }),
  });
  const late = await envelopes(stale.transport).run({ check: "dsh", runtimeId: OTHER });
  expect(late.published && late.envelope.outcome).toBe("unverified");
  expect(late.published && late.envelope.code).toBe("MALFORMED_RESPONSE");
});

test("requires the one-process, one-profile-call construction", async () => {
  for (const patch of [{ getProfileCalls: 2 }, { processes: 2 }, { prefetched: true }]) {
    const candidate = probe({}, (request) => ({
      attempt: request.attempt,
      runtimeId: request.runtimeId,
      profile: "factory-brain",
      plugin: "@mstar-factory/dsh-brain-check",
      pluginVersion: "0.1.0",
      processes: 1,
      getProfileCalls: 1,
      prefetched: false,
      status: "unauthenticated",
      code: null,
      ...patch,
    }));
    const settlement = await envelopes(candidate.transport).run({ check: "account", runtimeId: RUNTIME });
    expect(settlement.published && settlement.envelope.outcome).toBe("unverified");
    expect(settlement.published && settlement.envelope.code).toBe("MALFORMED_RESPONSE");
  }
});

test("a supported unauthenticated answer proves connectivity only", async () => {
  const { transport } = probe({});
  const settlement = await envelopes(transport).run({ check: "account", runtimeId: RUNTIME });
  expect(settlement.published).toBe(true);
  if (settlement.published) {
    expect(settlement.envelope.outcome).toBe("verified");
    expect(settlement.envelope.payload).toMatchObject({ runtimeId: RUNTIME, account: "unauthenticated" });
  }
});

test("carries the dedicated target's opaque identities through every payload", async () => {
  const home = "0123456789abcdef";
  const workspace = "fedcba9876543210";
  const target = { profileId: "factory-brain", dshHome: home, workspaceDir: workspace };
  const { transport } = probe({
    dsh: (attempt, runtimeId) => ({
      status: "verified",
      attempt,
      runtimeId,
      version: "0.3.0-rc.1",
      nodeVersion: "v24.23.0",
      ...target,
    }),
    account: (attempt, runtimeId) => ({
      attempt,
      runtimeId,
      profile: "factory-brain",
      plugin: "@mstar-factory/dsh-brain-check",
      pluginVersion: "0.1.0",
      processes: 1,
      getProfileCalls: 1,
      prefetched: false,
      status: "verified",
      code: null,
      target: home,
      ...target,
    }),
  });

  const dsh = await envelopes(transport).run({ check: "dsh", runtimeId: RUNTIME });
  expect(dsh.published && dsh.envelope.outcome).toBe("verified");
  if (dsh.published) expect(dsh.envelope.payload).toMatchObject({ runtimeId: RUNTIME, ...target });

  const account = await envelopes(transport).run({ check: "account", runtimeId: RUNTIME });
  expect(account.published && account.envelope.outcome).toBe("verified");
  if (account.published) expect(account.envelope.payload).toMatchObject({ runtimeId: RUNTIME, ...target });
});

test("stopping aborts the owned native check and claims no host result", async () => {
  const hanging = probe({});
  const runner = envelopes(hanging.transport);
  const pending = runner.run({ check: "account", runtimeId: RUNTIME });
  const stopped = runner.stop();
  expect(stopped?.outcome).toBe("stopped");
  const settlement = await pending;
  expect(settlement.published).toBe(true);
  if (settlement.published) expect(settlement.envelope.outcome).toBe("stopped");
  expect(hanging.calls.cancel).toEqual(["a1-cycle-1"]);
});

test("every attempt carries the runner's cycle and number", async () => {
  const { transport, calls } = probe({});
  const runner = createHostProofRunner(transport, { cycleId: "cycle-9" });
  await runner.run({ check: "account", runtimeId: RUNTIME });
  await runner.run({ check: "account", runtimeId: RUNTIME });
  expect(calls.account.map((call) => call.attempt)).toEqual(["a1-cycle-9", "a2-cycle-9"]);
});
