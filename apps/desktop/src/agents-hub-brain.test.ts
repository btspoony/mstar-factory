import { expect, test } from "nsh/test";
import { AgentsHub } from "agents-hub";
import type {
  AdaptationView,
  ContractView,
  DiscoveryView,
  FrameView,
  ProbeView,
  ReclaimProofView,
  RefusalCode,
  RuntimeView,
  SessionProfileView,
  TurnOutcomeView,
  TurnRequestView,
} from "agents-hub";
import type {
  ExternalBrainFrame,
  ExternalBrainPort,
  ExternalBrainReclaimProof,
  ExternalBrainRefusalCode,
  ExternalBrainResult,
} from "../../../packages/hub/src/external-brain-port.ts";
import {
  createAgentsHubBrainPort,
  type AgentsHubBrainHub,
  type AgentsHubBrainSession,
} from "./agents-hub-brain";

const ENTRY = "claude";
const OTHER_ENTRY = "codex";
const HANDLE = `rt_${"a".repeat(32)}`;
const OTHER_HANDLE = `rt_${"b".repeat(32)}`;
const TARGET = { id: ENTRY, executable: ENTRY } as const;

function adaptation(
  entry: string,
  supportedProfiles: readonly SessionProfileView[],
): AdaptationView {
  return {
    entry,
    status: "supported",
    reason: "ready",
    supportedProfiles: [...supportedProfiles],
    profileBindings: [],
    catalogAvailable: false,
    catalogTier: "unavailable",
  };
}

function discovery(overrides: Partial<DiscoveryView> = {}): DiscoveryView {
  return {
    runtimes: [],
    notInstalled: [],
    probeFailed: [],
    untrusted: [],
    adaptations: [],
    spellings: [],
    ...overrides,
  };
}

function agenticDiscovery(): DiscoveryView {
  return discovery({
    runtimes: [{ handle: HANDLE, entry: ENTRY }],
    adaptations: [adaptation(ENTRY, ["agentic"])],
  });
}

function probeView(runtime: RuntimeView): ProbeView {
  return {
    runtime,
    driver: "acp",
    profile: "agentic",
    negotiated: {
      streaming: true,
      cancel: true,
      permissionPolicy: true,
      mcpInjection: true,
      resume: false,
    },
    support: {
      streaming: "supported",
      cancel: "supported",
      permissionPolicy: "supported",
      mcpInjection: "supported",
      resume: "not_implemented",
    },
    supportedProfiles: ["agentic"],
    pureReasoningSupport: {
      zeroToolSeal: "not_implemented",
      destinationAttestation: "not_implemented",
    },
    structuredShotSupport: { outputSchema: "not_implemented" },
    hostAuth: "unobserved",
    handshakeMs: 1,
  };
}

function proof(overrides: Partial<ReclaimProofView> = {}): ReclaimProofView {
  return {
    reason: "shutdown",
    leaderExit: "gone",
    treeExit: "gone",
    survivors: 0,
    abort: "not_requested",
    cleanup: "done",
    escalatedToKill: false,
    class: "reclaimed",
    ...overrides,
  };
}

interface FakeSessionOptions {
  readonly frames?: readonly FrameView[];
  readonly outcome?: TurnOutcomeView;
  readonly proof?: ReclaimProofView;
  readonly closeError?: unknown;
  readonly waitForCancel?: boolean;
  readonly cancelError?: unknown;
  readonly neverSettles?: boolean;
}

interface FakeSession {
  readonly session: AgentsHubBrainSession;
  readonly turnRequests: TurnRequestView[];
  readonly cancelCount: () => number;
  readonly closeCount: () => number;
}

function fakeSession(options: FakeSessionOptions = {}): FakeSession {
  const turnRequests: TurnRequestView[] = [];
  let cancelCount = 0;
  let closeCount = 0;
  let releaseTurn: ((outcome: TurnOutcomeView) => void) | null = null;
  // The app targets ES2023, so `Promise.withResolvers` is unavailable here.
  const gate = options.waitForCancel
    ? new Promise<TurnOutcomeView>((resolve) => {
        releaseTurn = resolve;
      })
    : null;
  const session: AgentsHubBrainSession = {
    async turn(request, onFrame) {
      turnRequests.push(request);
      for (const frame of options.frames ?? []) onFrame?.(frame);
      if (options.neverSettles) return await new Promise<TurnOutcomeView>(() => {});
      if (gate) return await gate;
      return options.outcome ?? { stop: { reason: "end_turn" } };
    },
    async cancel() {
      cancelCount += 1;
      if (options.cancelError !== undefined) throw options.cancelError;
      releaseTurn?.({ stop: { reason: "cancelled" } });
    },
    async close() {
      closeCount += 1;
      if (options.closeError !== undefined) throw options.closeError;
      return options.proof ?? proof();
    },
  };
  return {
    session,
    turnRequests,
    cancelCount: () => cancelCount,
    closeCount: () => closeCount,
  };
}

interface FakeHubOptions {
  readonly discovery?: () => Promise<DiscoveryView>;
  readonly probeFor?: (runtime: RuntimeView, profile: SessionProfileView) => Promise<ProbeView>;
  readonly openSession?: (
    runtime: RuntimeView,
    contract: ContractView,
  ) => Promise<AgentsHubBrainSession>;
}

interface FakeHub {
  readonly hub: AgentsHubBrainHub;
  readonly calls: {
    readonly discover: () => number;
    readonly probeFor: { runtime: RuntimeView; profile: SessionProfileView }[];
    readonly openSession: { runtime: RuntimeView; contract: ContractView }[];
  };
}

function fakeHub(options: FakeHubOptions = {}): FakeHub {
  let discoverCount = 0;
  const probeCalls: { runtime: RuntimeView; profile: SessionProfileView }[] = [];
  const openCalls: { runtime: RuntimeView; contract: ContractView }[] = [];
  const hub: AgentsHubBrainHub = {
    async discover() {
      discoverCount += 1;
      return options.discovery ? await options.discovery() : agenticDiscovery();
    },
    async probeFor(runtime, profile) {
      probeCalls.push({ runtime, profile });
      if (options.probeFor) return await options.probeFor(runtime, profile);
      return probeView(runtime);
    },
    async openSession(runtime, contract) {
      openCalls.push({ runtime, contract });
      if (options.openSession) return await options.openSession(runtime, contract);
      return fakeSession().session;
    },
  };
  return {
    hub,
    calls: {
      discover: () => discoverCount,
      probeFor: probeCalls,
      openSession: openCalls,
    },
  };
}

async function discovered(options: FakeHubOptions = {}): Promise<{
  port: ExternalBrainPort;
  fake: FakeHub;
}> {
  const fake = fakeHub(options);
  const port = createAgentsHubBrainPort(fake.hub);
  const found = await port.discover();
  expect(found.ok).toBe(true);
  return { port, fake };
}

const PROBE_MAPPING: Record<RefusalCode, ExternalBrainRefusalCode> = {
  NOT_INSTALLED: "NOT_INSTALLED",
  HOST_AUTH_UNAVAILABLE: "HOST_AUTH_UNAVAILABLE",
  TIMEOUT: "TIMEOUT",
  CANCELLED: "CANCELLED",
  UNSUPPORTED: "UNSUPPORTED",
  CAPABILITY_UNPROVEN: "UNSUPPORTED",
  UNKNOWN_RUNTIME: "UNSUPPORTED",
  UNTRUSTED_FILE: "UNSUPPORTED",
  INVALID_INPUT: "UNSUPPORTED",
  PROBE_FAILED: "PROBE_FAILED",
  SPAWN_FAILED: "PROBE_FAILED",
  PROTOCOL_ERROR: "PROBE_FAILED",
  INTERNAL: "PROBE_FAILED",
  CONSENT_MISSING: "PROBE_FAILED",
  PRELUDE_STATE_MISSING: "PROBE_FAILED",
  SEAL_SYSTEM_PROMPT_NOT_EMPTY: "PROBE_FAILED",
  SEAL_TOOLS_NOT_EMPTY: "PROBE_FAILED",
  SEAL_HISTORY_NOT_EMPTY: "PROBE_FAILED",
  PRELUDE_MODEL_UNREADABLE: "PROBE_FAILED",
  PRELUDE_MODEL_LIST_NOT_PINNED: "PROBE_FAILED",
  DESTINATION_CHANGED: "PROBE_FAILED",
  UPSTREAM_CHANGED: "PROBE_FAILED",
  DESCENDANTS_ALIVE: "PROBE_FAILED",
  RECLAIM_UNVERIFIED: "PROBE_FAILED",
  HANDLE_CLOSED: "PROBE_FAILED",
};

const PROVIDER_MAPPING: Record<RefusalCode, ExternalBrainRefusalCode> = {
  ...PROBE_MAPPING,
  PROBE_FAILED: "PROVIDER_FAILED",
  SPAWN_FAILED: "PROVIDER_FAILED",
  PROTOCOL_ERROR: "PROVIDER_FAILED",
  INTERNAL: "PROVIDER_FAILED",
  CONSENT_MISSING: "PROVIDER_FAILED",
  PRELUDE_STATE_MISSING: "PROVIDER_FAILED",
  SEAL_SYSTEM_PROMPT_NOT_EMPTY: "PROVIDER_FAILED",
  SEAL_TOOLS_NOT_EMPTY: "PROVIDER_FAILED",
  SEAL_HISTORY_NOT_EMPTY: "PROVIDER_FAILED",
  PRELUDE_MODEL_UNREADABLE: "PROVIDER_FAILED",
  PRELUDE_MODEL_LIST_NOT_PINNED: "PROVIDER_FAILED",
  DESTINATION_CHANGED: "PROVIDER_FAILED",
  UPSTREAM_CHANGED: "PROVIDER_FAILED",
  DESCENDANTS_ALIVE: "PROVIDER_FAILED",
  RECLAIM_UNVERIFIED: "PROVIDER_FAILED",
  HANDLE_CLOSED: "PROVIDER_FAILED",
};

function expectRefusal(
  result: ExternalBrainResult<unknown>,
  code: ExternalBrainRefusalCode,
): void {
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.code).toBe(code);
  expect(result.message.length).toBeGreaterThan(0);
  expect(result.message).not.toContain("/");
  expect(result.message).not.toContain("pid");
  expect(result.message).not.toMatch(/\d{3,}/);
}

test("discover filters to agentic runtimes and returns opaque targets", async () => {
  const duplicate = `rt_${"d".repeat(32)}`;
  const fake = fakeHub({
    discovery: async () =>
      discovery({
        runtimes: [
          { handle: HANDLE, entry: ENTRY },
          { handle: OTHER_HANDLE, entry: OTHER_ENTRY },
          { handle: `rt_${"c".repeat(32)}`, entry: "no-row" },
          { handle: duplicate, entry: ENTRY },
        ],
        adaptations: [
          adaptation(ENTRY, ["agentic", "pure_reasoning"]),
          adaptation(OTHER_ENTRY, ["pure_reasoning"]),
        ],
      }),
  });
  const port = createAgentsHubBrainPort(fake.hub);
  const found = await port.discover();
  expect(fake.calls.discover()).toBe(1);
  expect(found).toEqual({ ok: true, value: [{ id: ENTRY, executable: ENTRY }] });
  if (!found.ok) return;
  const serialized = JSON.stringify(found.value);
  expect(serialized).not.toContain("rt_");
  expect(serialized).not.toContain(HANDLE);
  expect(serialized).not.toContain(duplicate);
  expect(serialized).not.toContain("/");
});

test("discover maps refusals and non-refusals to constant probe failures", async () => {
  const leak = "/Users/example/.secret/harness pid 4242";
  const internal = fakeHub({
    discovery: async () => {
      throw { code: "INTERNAL", message: leak };
    },
  });
  expectRefusal(await createAgentsHubBrainPort(internal.hub).discover(), "PROBE_FAILED");

  const missing = fakeHub({
    discovery: async () => {
      throw { code: "NOT_INSTALLED", message: leak };
    },
  });
  expectRefusal(await createAgentsHubBrainPort(missing.hub).discover(), "NOT_INSTALLED");

  const opaque = fakeHub({
    discovery: async () => {
      throw new Error(leak);
    },
  });
  expectRefusal(await createAgentsHubBrainPort(opaque.hub).discover(), "PROBE_FAILED");
});

test("probe uses the discovered runtime and refuses unknown targets", async () => {
  const { port, fake } = await discovered();
  const ok = await port.probe(TARGET);
  expect(ok).toEqual({ ok: true, value: undefined });
  expect(fake.calls.probeFor.length).toBe(1);
  expect(fake.calls.probeFor[0].runtime).toEqual({ handle: HANDLE, entry: ENTRY });
  expect(fake.calls.probeFor[0].profile).toBe("agentic");

  const unknown = await port.probe({ id: "missing", executable: "missing" });
  expectRefusal(unknown, "UNSUPPORTED");
  expect(fake.calls.probeFor.length).toBe(1);
});

test("probe maps every agents-hub refusal code without leaking host details", async () => {
  let thrown: unknown;
  const fake = fakeHub({
    probeFor: async () => {
      throw thrown;
    },
  });
  const port = createAgentsHubBrainPort(fake.hub);
  const found = await port.discover();
  expect(found.ok).toBe(true);

  for (const code of AgentsHub.refusalCodes()) {
    thrown = { code, message: "/Users/example/private pid 424242" };
    const result = await port.probe(TARGET);
    expectRefusal(result, PROBE_MAPPING[code]);
  }

  thrown = new Error("/Users/example/private pid 424242");
  expectRefusal(await port.probe(TARGET), "PROBE_FAILED");
});

test("openSession forwards the agentic contract and wraps the session", async () => {
  const created = fakeSession();
  const { port, fake } = await discovered({
    openSession: async () => created.session,
  });
  const opened = await port.openSession({ target: TARGET });
  expect(opened.ok).toBe(true);
  if (opened.ok) {
    expect(opened.value.pgid).toBeNull();
    expect(typeof opened.value.turn).toBe("function");
    expect(typeof opened.value.cancel).toBe("function");
    expect(typeof opened.value.close).toBe("function");
  }
  expect(fake.calls.openSession.length).toBe(1);
  expect(fake.calls.openSession[0].runtime).toEqual({ handle: HANDLE, entry: ENTRY });
  expect(fake.calls.openSession[0].contract).toEqual({ profile: "agentic" });
  expect(Object.keys(fake.calls.openSession[0].contract)).toEqual(["profile"]);

  const modelled = await port.openSession({ target: TARGET, model: "mock-model" });
  expect(modelled.ok).toBe(true);
  expect(fake.calls.openSession[1].contract).toEqual({
    profile: "agentic",
    model: { modelId: "mock-model" },
  });

  const unknown = await port.openSession({ target: { id: "missing", executable: "missing" } });
  expectRefusal(unknown, "UNSUPPORTED");
  expect(fake.calls.openSession.length).toBe(2);
});

test("openSession maps every refusal code as a provider failure", async () => {
  let thrown: unknown;
  const fake = fakeHub({
    openSession: async () => {
      throw thrown;
    },
  });
  const port = createAgentsHubBrainPort(fake.hub);
  const found = await port.discover();
  expect(found.ok).toBe(true);

  for (const code of AgentsHub.refusalCodes()) {
    thrown = { code, message: "/Users/example/private pid 424242" };
    expectRefusal(await port.openSession({ target: TARGET }), PROVIDER_MAPPING[code]);
  }
});

test("turn maps all five frame kinds and appends a status with usage", async () => {
  const frames: FrameView[] = [
    { kind: "text", seq: 1, delta: "hi" },
    { kind: "thought", seq: 2, delta: "hmm" },
    { kind: "tool_call", seq: 3, id: "call-1", name: "read", input: { path: "fixture" } },
    { kind: "tool_call_update", seq: 4, id: "call-1", output: "done" },
    { kind: "status", seq: 5, message: "running" },
  ];
  const created = fakeSession({
    frames,
    outcome: { stop: { reason: "end_turn" }, usage: { inputTokens: 11, outputTokens: 7 } },
  });
  const { port } = await discovered({ openSession: async () => created.session });
  const opened = await port.openSession({ target: TARGET });
  expect(opened.ok).toBe(true);
  if (!opened.ok) return;

  const seen: ExternalBrainFrame[] = [];
  const result = await opened.value.turn("hello", (frame) => seen.push(frame));
  expect(result).toEqual({ ok: true, value: undefined });
  expect(created.turnRequests).toEqual([{ prompt: "hello" }]);
  expect(seen).toEqual([
    { kind: "text", text: "hi" },
    { kind: "thought", text: "hmm" },
    { kind: "tool_call", callId: "call-1", name: "read", input: { path: "fixture" } },
    { kind: "tool_call_update", callId: "call-1", status: "completed", output: "done" },
    { kind: "status", status: "running" },
    {
      kind: "status",
      status: "end_turn",
      usage: { inputTokens: 11, cacheReadTokens: null, cacheWriteTokens: null, outputTokens: 7 },
    },
  ]);
});

test("turn appends a usage-free status and validates its prompt", async () => {
  const created = fakeSession({ outcome: { stop: { reason: "cancelled" } } });
  const { port } = await discovered({ openSession: async () => created.session });
  const opened = await port.openSession({ target: TARGET });
  if (!opened.ok) throw new Error("session did not open");

  const seen: ExternalBrainFrame[] = [];
  const result = await opened.value.turn("hello", (frame) => seen.push(frame));
  expect(result).toEqual({ ok: true, value: undefined });
  expect(seen).toEqual([{ kind: "status", status: "cancelled" }]);
  expect("usage" in seen[0]).toBe(false);

  const invalid = await opened.value.turn(42 as unknown as string, () => {});
  expectRefusal(invalid, "INVALID_REQUEST");
  expect(created.turnRequests.length).toBe(1);
});

test("turn maps every refusal code as a provider failure", async () => {
  let thrown: unknown;
  const created = fakeSession();
  const gate = created.session;
  gate.turn = async () => {
    throw thrown;
  };
  const { port } = await discovered({ openSession: async () => gate });
  const opened = await port.openSession({ target: TARGET });
  if (!opened.ok) throw new Error("session did not open");

  for (const code of AgentsHub.refusalCodes()) {
    thrown = { code, message: "/Users/example/private pid 424242" };
    expectRefusal(await opened.value.turn("hello", () => {}), PROVIDER_MAPPING[code]);
  }

  thrown = new Error("/Users/example/private pid 424242");
  expectRefusal(await opened.value.turn("hello", () => {}), "PROVIDER_FAILED");
});

test("aborting the turn signal cancels the underlying session", async () => {
  const created = fakeSession({ waitForCancel: true });
  const { port } = await discovered({ openSession: async () => created.session });
  const opened = await port.openSession({ target: TARGET });
  if (!opened.ok) throw new Error("session did not open");

  const controller = new AbortController();
  const seen: ExternalBrainFrame[] = [];
  const pending = opened.value.turn("wait", (frame) => seen.push(frame), controller.signal);
  controller.abort();
  const result = await pending;
  expect(result).toEqual({
    ok: false,
    code: "CANCELLED",
    message: "The external harness operation was cancelled.",
  });
  expect(created.cancelCount()).toBe(1);
  expect(seen).toEqual([]);

  opened.value.cancel();
  expect(created.cancelCount()).toBe(2);
});

test("an aborted signal settles CANCELLED before starting and when native cancel rejects", async () => {
  const preAborted = new AbortController();
  preAborted.abort();
  const untouched = fakeSession();
  const prePort = createAgentsHubBrainPort(
    fakeHub({ openSession: async () => untouched.session }).hub,
  );
  const discoveredPre = await prePort.discover();
  expect(discoveredPre.ok).toBe(true);
  const preOpened = await prePort.openSession({ target: TARGET });
  if (!preOpened.ok) throw new Error("session did not open");

  const preSeen: ExternalBrainFrame[] = [];
  expect(
    await preOpened.value.turn("never", (frame) => preSeen.push(frame), preAborted.signal),
  ).toEqual({
    ok: false,
    code: "CANCELLED",
    message: "The external harness operation was cancelled.",
  });
  expect(untouched.turnRequests).toEqual([]);
  expect(untouched.cancelCount()).toBe(0);
  expect(preSeen).toEqual([]);

  const stuck = fakeSession({
    neverSettles: true,
    cancelError: new Error("/private/cancel pid 99"),
  });
  const { port } = await discovered({ openSession: async () => stuck.session });
  const opened = await port.openSession({ target: TARGET });
  if (!opened.ok) throw new Error("session did not open");

  const controller = new AbortController();
  const seen: ExternalBrainFrame[] = [];
  const pending = opened.value.turn("hang", (frame) => seen.push(frame), controller.signal);
  controller.abort();
  expect(await pending).toEqual({
    ok: false,
    code: "CANCELLED",
    message: "The external harness operation was cancelled.",
  });
  expect(stuck.cancelCount()).toBe(1);
  expect(seen).toEqual([]);
  expect(await opened.value.close()).toEqual({ pgid: null, treeState: "gone" });
  expect(stuck.closeCount()).toBe(1);
});

test("cancel swallows a rejected cancellation call", async () => {
  const created = fakeSession({ cancelError: new Error("/private/cancel pid 99") });
  const { port } = await discovered({ openSession: async () => created.session });
  const opened = await port.openSession({ target: TARGET });
  if (!opened.ok) throw new Error("session did not open");

  expect(opened.value.cancel()).toBeUndefined();
  await Promise.resolve();
  expect(created.cancelCount()).toBe(1);
});

test("close maps every reclaim proof tree exit without exposing a pid", async () => {
  const cases: readonly { treeExit: string; expected: ExternalBrainReclaimProof["treeState"] }[] = [
    { treeExit: "gone", expected: "gone" },
    { treeExit: "zombies_only", expected: "gone" },
    { treeExit: "alive", expected: "alive" },
    { treeExit: "unverified", expected: "unverified" },
    { treeExit: "unknown", expected: "unverified" },
  ];
  for (const entry of cases) {
    const created = fakeSession({ proof: proof({ treeExit: entry.treeExit }) });
    const { port } = await discovered({ openSession: async () => created.session });
    const opened = await port.openSession({ target: TARGET });
    if (!opened.ok) throw new Error("session did not open");
    const closed = await opened.value.close();
    expect(closed).toEqual({ pgid: null, treeState: entry.expected });
    expect("pgid" in closed).toBe(true);
    expect(created.closeCount()).toBe(1);
  }

  const broken = fakeSession({
    closeError: { code: "RECLAIM_UNVERIFIED", message: "/private/path pid 4242" },
  });
  const { port } = await discovered({ openSession: async () => broken.session });
  const opened = await port.openSession({ target: TARGET });
  if (!opened.ok) throw new Error("session did not open");
  expect(await opened.value.close()).toEqual({ pgid: null, treeState: "unverified" });
});
