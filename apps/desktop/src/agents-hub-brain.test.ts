import { expect, test } from "nsh/test";
import { AgentsHub } from "agents-hub";
import type {
  AdaptationView,
  CatalogTier,
  ContractView,
  DiscoveryOptionsView,
  DiscoveryView,
  FrameView,
  ModelCatalogView,
  ModelView,
  ProbeView,
  ProviderView,
  ReclaimProofView,
  RefusalCode,
  RuntimeView,
  SessionProfileView,
  TreeExit,
  TurnOutcomeView,
  TurnRequestView,
} from "agents-hub";
import type { LeaseDb } from "../../../packages/node/src/workspace/lease.ts";
import type {
  ExternalBrainFrame,
  ExternalBrainOpenRequest,
  ExternalBrainPort,
  ExternalBrainReclaimProof,
  ExternalBrainRefusalCode,
  ExternalBrainResult,
  ExternalBrainSession,
  ExternalBrainTarget,
} from "../../../packages/hub/src/external-brain-port.ts";
import {
  createHandoffCompactor,
  ensureHandoffHeaderSchema,
  HANDOFF_MAX_BYTES,
  HANDOFF_SOFT_THRESHOLD_BYTES,
  loadHandoffHeader,
  truncateUtf8Bytes,
} from "../../../packages/hub/src/handoff-header.ts";
import {
  createAgentsHubBrainPort,
  createDefaultHandoffCompactor,
  type AgentsHubBrainHub,
  type AgentsHubBrainSession,
} from "./agents-hub-brain";
import { openStore } from "./store-nsh";

const ENTRY = "claude";
const OTHER_ENTRY = "codex";
const HANDLE = `rt_${"a".repeat(32)}`;
const OTHER_HANDLE = `rt_${"b".repeat(32)}`;
const TARGET = { id: ENTRY, executable: ENTRY } as const;

function adaptation(
  entry: string,
  supportedProfiles: readonly SessionProfileView[],
  catalogTier: CatalogTier = "unavailable",
): AdaptationView {
  return {
    entry,
    status: "ready",
    reason: "none",
    supportedProfiles: [...supportedProfiles],
    profileBindings: [],
    catalogAvailable: false,
    catalogTier,
  };
}

function modelView(overrides: Partial<ModelView> = {}): ModelView {
  return {
    modelId: "claude-x",
    isDefault: true,
    capabilities: ["tools", "vision"],
    inputModalities: ["text"],
    reasoningEfforts: ["low", "high"],
    serviceTiers: [],
    ...overrides,
  };
}

function providerView(overrides: Partial<ProviderView> = {}): ProviderView {
  return {
    id: "anthropic",
    models: [modelView()],
    kind: "real",
    displayName: "Anthropic",
    isDefault: true,
    canEdit: false,
    ...overrides,
  };
}

function catalogView(overrides: Partial<ModelCatalogView> = {}): ModelCatalogView {
  return {
    providers: [providerView()],
    source: "cli_recipe",
    customizable: false,
    harnessId: ENTRY,
    defaultProvider: "anthropic",
    defaultModel: "claude-x",
    droppedCount: 0,
    ...overrides,
  };
}

function discovery(overrides: Partial<DiscoveryView> = {}): DiscoveryView {
  return {
    runtimes: [],
    notInstalled: [],
    probeFailed: [],
    probeFailedReasons: [],
    untrusted: [],
    untrustedReasons: [],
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
  readonly models?: readonly ModelView[];
  readonly current?: ModelView | null;
  readonly modelsError?: unknown;
  readonly currentError?: unknown;
  readonly resumeToken?: string | null;
  readonly steerError?: unknown;
}

interface FakeSession {
  readonly session: AgentsHubBrainSession;
  readonly turnRequests: TurnRequestView[];
  readonly steerPrompts: readonly string[];
  readonly cancelCount: () => number;
  readonly closeCount: () => number;
}

function fakeSession(options: FakeSessionOptions = {}): FakeSession {
  const turnRequests: TurnRequestView[] = [];
  const steerPrompts: string[] = [];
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
    async advertisedModels() {
      if (options.modelsError !== undefined) throw options.modelsError;
      return [...(options.models ?? [])];
    },
    async currentModel() {
      if (options.currentError !== undefined) throw options.currentError;
      return options.current ?? null;
    },
    resumeToken() {
      return options.resumeToken ?? null;
    },
    async steer(prompt) {
      steerPrompts.push(prompt);
      if (options.steerError !== undefined) throw options.steerError;
    },
  };
  return {
    session,
    turnRequests,
    steerPrompts,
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
  readonly listModels?: (runtime: RuntimeView) => Promise<ModelCatalogView>;
}

interface FakeHub {
  readonly hub: AgentsHubBrainHub;
  readonly calls: {
    readonly discover: () => number;
    readonly discoverOptions: (DiscoveryOptionsView | null | undefined)[];
    readonly probeFor: { runtime: RuntimeView; profile: SessionProfileView }[];
    readonly openSession: { runtime: RuntimeView; contract: ContractView }[];
    readonly listModels: RuntimeView[];
  };
}

function fakeHub(options: FakeHubOptions = {}): FakeHub {
  let discoverCount = 0;
  const discoverOptions: (DiscoveryOptionsView | null | undefined)[] = [];
  const probeCalls: { runtime: RuntimeView; profile: SessionProfileView }[] = [];
  const openCalls: { runtime: RuntimeView; contract: ContractView }[] = [];
  const listCalls: RuntimeView[] = [];
  const hub: AgentsHubBrainHub = {
    async discover(discoverOpts) {
      discoverCount += 1;
      discoverOptions.push(discoverOpts);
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
    async listModels(runtime) {
      listCalls.push(runtime);
      if (options.listModels) return await options.listModels(runtime);
      return catalogView();
    },
  };
  return {
    hub,
    calls: {
      discover: () => discoverCount,
      discoverOptions,
      probeFor: probeCalls,
      openSession: openCalls,
      listModels: listCalls,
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
  RATE_LIMITED: "RATE_LIMITED",
  QUOTA_EXCEEDED: "QUOTA_EXCEEDED",
  MODEL_NOT_FOUND: "MODEL_NOT_FOUND",
  CONTEXT_OVERFLOW: "CONTEXT_OVERFLOW",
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

const RETRYABLE: Record<ExternalBrainRefusalCode, boolean> = {
  RATE_LIMITED: true,
  TIMEOUT: true,
  PROVIDER_FAILED: true,
  QUOTA_EXCEEDED: false,
  MODEL_NOT_FOUND: false,
  CONTEXT_OVERFLOW: false,
  HOST_AUTH_UNAVAILABLE: false,
  UNSUPPORTED: false,
  CANCELLED: false,
  NOT_INSTALLED: false,
  PROBE_FAILED: false,
  INVALID_REQUEST: false,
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
  expect(found).toEqual({
    ok: true,
    value: [{ id: ENTRY, executable: ENTRY, catalogTier: "unavailable" }],
  });
  if (!found.ok) return;
  const serialized = JSON.stringify(found.value);
  expect(serialized).not.toContain("rt_");
  expect(serialized).not.toContain(HANDLE);
  expect(serialized).not.toContain(duplicate);
  expect(serialized).not.toContain("/");
});

test("discover keeps 0.5.0 failure reason categories out of opaque targets", async () => {
  const fake = fakeHub({
    discovery: async () =>
      discovery({
        runtimes: [{ handle: HANDLE, entry: ENTRY }],
        adaptations: [adaptation(ENTRY, ["agentic"])],
        probeFailedReasons: [{ entry: OTHER_ENTRY, reason: "probe_timeout" }],
        untrustedReasons: [{ entry: "dsh", reason: "untrusted_executable" }],
      }),
  });
  const port = createAgentsHubBrainPort(fake.hub);
  const found = await port.discover();
  expect(found).toEqual({
    ok: true,
    value: [{ id: ENTRY, executable: ENTRY, catalogTier: "unavailable" }],
  });
  if (!found.ok) return;
  const serialized = JSON.stringify(found.value);
  expect(serialized).not.toContain(OTHER_ENTRY);
  expect(serialized).not.toContain("probe_timeout");
  expect(serialized).not.toContain("untrusted_executable");
  expect(serialized).not.toContain(HANDLE);
});

test("discover carries each adaptation row's catalogTier", async () => {
  const fake = fakeHub({
    discovery: async () =>
      discovery({
        runtimes: [
          { handle: HANDLE, entry: ENTRY },
          { handle: OTHER_HANDLE, entry: OTHER_ENTRY },
        ],
        adaptations: [
          adaptation(ENTRY, ["agentic"], "catalog"),
          adaptation(OTHER_ENTRY, ["agentic"], "session_advertised"),
        ],
      }),
  });
  const port = createAgentsHubBrainPort(fake.hub);
  expect(await port.discover()).toEqual({
    ok: true,
    value: [
      { id: ENTRY, executable: ENTRY, catalogTier: "catalog" },
      { id: OTHER_ENTRY, executable: OTHER_ENTRY, catalogTier: "session_advertised" },
    ],
  });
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

  const modelled = await port.openSession({ target: TARGET, model: { modelId: "mock-model" } });
  expect(modelled.ok).toBe(true);
  expect(fake.calls.openSession[1].contract).toEqual({
    profile: "agentic",
    model: { modelId: "mock-model" },
  });

  const unknown = await port.openSession({ target: { id: "missing", executable: "missing" } });
  expectRefusal(unknown, "UNSUPPORTED");
  expect(fake.calls.openSession.length).toBe(2);
});

test("openSession forwards cwd and provider/modelId and prepares the cwd before opening", async () => {
  const created = fakeSession();
  const order: string[] = [];
  const createdDirs: { readonly path: string; readonly options: { readonly recursive: boolean } }[] = [];
  const fake = fakeHub({
    openSession: async () => {
      order.push("open");
      return created.session;
    },
  });
  const port = createAgentsHubBrainPort(fake.hub, {
    mkdir: async (path, options) => {
      order.push(`mkdir:${path}`);
      createdDirs.push({ path, options });
    },
  });
  expect((await port.discover()).ok).toBe(true);
  const cwd = "/data/factories/factory-1/workspace";

  const opened = await port.openSession({
    target: TARGET,
    cwd,
    model: { provider: "anthropic", modelId: "claude-x" },
  });

  expect(opened.ok).toBe(true);
  expect(order).toEqual([`mkdir:${cwd}`, "open"]);
  expect(createdDirs).toEqual([{ path: cwd, options: { recursive: true } }]);
  expect(fake.calls.openSession[0]?.contract).toEqual({
    profile: "agentic",
    cwd,
    model: { modelId: "claude-x", provider: "anthropic" },
  });

  const failed = fakeHub({ openSession: async () => created.session });
  const refusing = createAgentsHubBrainPort(failed.hub, {
    mkdir: async () => {
      throw new Error("/private/workspace denied");
    },
  });
  expect((await refusing.discover()).ok).toBe(true);
  expectRefusal(await refusing.openSession({ target: TARGET, cwd }), "PROVIDER_FAILED");
  expect(failed.calls.openSession).toHaveLength(0);
});

test("probe, openSession and listModels lazily discover agentic runtimes once", async () => {
  const entry = "omp";
  const handle = `rt_${"c".repeat(32)}`;
  const created = fakeSession();
  const fake = fakeHub({
    discovery: async () =>
      discovery({
        runtimes: [{ handle, entry }],
        adaptations: [adaptation(entry, ["agentic"], "catalog")],
      }),
    openSession: async () => created.session,
  });
  const port = createAgentsHubBrainPort(fake.hub, {
    mkdir: async () => {},
  });
  const target = { id: entry, executable: entry };
  expect(fake.calls.discover()).toBe(0);

  expect(await port.probe(target)).toEqual({ ok: true, value: undefined });
  expect(fake.calls.discover()).toBe(1);
  expect(fake.calls.probeFor[0]?.runtime).toEqual({ handle, entry });
  expect(fake.calls.probeFor[0]?.profile).toBe("agentic");

  const cwd = "/data/factories/factory-1/workspace";
  const opened = await port.openSession({
    target,
    cwd,
    model: { provider: "anthropic", modelId: "claude-x" },
  });
  expect(opened.ok).toBe(true);
  expect(fake.calls.discover()).toBe(1);
  expect(fake.calls.openSession[0]?.runtime).toEqual({ handle, entry });
  expect(fake.calls.openSession[0]?.contract).toEqual({
    profile: "agentic",
    cwd,
    model: { modelId: "claude-x", provider: "anthropic" },
  });

  const models = await port.listModels!(target);
  expect(models.ok).toBe(true);
  expect(fake.calls.discover()).toBe(1);
  expect(fake.calls.listModels[0]).toEqual({ handle, entry });
});

test("concurrent lazy lookups share a single discovery refresh", async () => {
  const entry = "omp";
  const handle = `rt_${"d".repeat(32)}`;
  const fake = fakeHub({
    discovery: async () =>
      discovery({
        runtimes: [{ handle, entry }],
        adaptations: [adaptation(entry, ["agentic"])],
      }),
  });
  const port = createAgentsHubBrainPort(fake.hub);
  const target = { id: entry, executable: entry };
  const results = await Promise.all([
    port.probe(target),
    port.listModels!(target),
    port.probe(target),
  ]);
  expect(results.every((result) => result.ok)).toBe(true);
  expect(fake.calls.discover()).toBe(1);
});

test("lazy lookup returns UNSUPPORTED for an unknown target after refreshing", async () => {
  const fake = fakeHub();
  const port = createAgentsHubBrainPort(fake.hub);
  expectRefusal(await port.probe({ id: "missing", executable: "missing" }), "UNSUPPORTED");
  expect(fake.calls.discover()).toBe(1);
  expectRefusal(await port.listModels!({ id: "missing", executable: "missing" }), "UNSUPPORTED");
  expect(fake.calls.discover()).toBe(2);
  expect(fake.calls.probeFor).toHaveLength(0);
  expect(fake.calls.listModels).toHaveLength(0);
});

test("lazy discovery failures map to probe and turn refusals", async () => {
  const leak = "/Users/example/.secret/harness pid 4242";
  const target = { id: "omp", executable: "omp" };
  const makePort = () =>
    createAgentsHubBrainPort(
      fakeHub({
        discovery: async () => {
          throw new Error(leak);
        },
      }).hub,
    );
  expectRefusal(await makePort().probe(target), "PROBE_FAILED");
  expectRefusal(await makePort().listModels!(target), "PROBE_FAILED");
  expectRefusal(await makePort().openSession({ target }), "PROVIDER_FAILED");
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

test("listModels maps providers and models while keeping catalog semantics", async () => {
  const fake = fakeHub({
    listModels: async () =>
      catalogView({
        providers: [
          providerView({
            models: [modelView({ displayName: "Claude X", contextWindow: 200000, reasoningEfforts: ["high"] })],
          }),
          providerView({
            id: "managed",
            kind: "host_managed",
            displayName: null,
            isDefault: false,
            models: [
              modelView({
                modelId: "managed-1",
                displayName: null,
                contextWindow: null,
                isDefault: false,
                capabilities: [],
                reasoningEfforts: [],
              }),
            ],
          }),
        ],
        customizable: true,
        source: "opencode_models",
      }),
  });
  const port = createAgentsHubBrainPort(fake.hub);
  expect((await port.discover()).ok).toBe(true);

  expect(await port.listModels!(TARGET)).toEqual({
    ok: true,
    value: {
      providers: [
        {
          id: "anthropic",
          kind: "real",
          displayName: "Anthropic",
          isDefault: true,
          models: [
            {
              modelId: "claude-x",
              displayName: "Claude X",
              isDefault: true,
              contextWindow: 200000,
              capabilities: ["tools", "vision"],
              reasoningEfforts: ["high"],
            },
          ],
        },
        {
          id: "managed",
          kind: "host_managed",
          isDefault: false,
          models: [{ modelId: "managed-1", isDefault: false, capabilities: [], reasoningEfforts: [] }],
        },
      ],
      defaultProvider: "anthropic",
      defaultModel: "claude-x",
      customizable: true,
      source: "opencode_models",
    },
  });
  expect(fake.calls.listModels).toEqual([{ handle: HANDLE, entry: ENTRY }]);

  expectRefusal(await port.listModels!({ id: "missing", executable: "missing" }), "UNSUPPORTED");
});

test("listModels maps every refusal code as a probe failure", async () => {
  let thrown: unknown;
  const fake = fakeHub({
    listModels: async () => {
      throw thrown;
    },
  });
  const port = createAgentsHubBrainPort(fake.hub);
  expect((await port.discover()).ok).toBe(true);

  for (const code of AgentsHub.refusalCodes()) {
    thrown = { code, message: "/Users/example/private pid 424242" };
    expectRefusal(await port.listModels!(TARGET), PROBE_MAPPING[code]);
  }

  thrown = new Error("/Users/example/private pid 424242");
  expectRefusal(await port.listModels!(TARGET), "PROBE_FAILED");
});

test("advertisedModels and currentModel map ModelView entries for an open session", async () => {
  const created = fakeSession({
    models: [
      modelView({ displayName: "Claude X", contextWindow: 200000, reasoningEfforts: ["high"] }),
      modelView({ modelId: "claude-y", displayName: null, contextWindow: null, isDefault: false }),
    ],
    current: modelView({
      modelId: "claude-y",
      displayName: null,
      contextWindow: null,
      isDefault: false,
      capabilities: [],
      reasoningEfforts: [],
    }),
  });
  const { port } = await discovered({ openSession: async () => created.session });
  const opened = await port.openSession({ target: TARGET });
  if (!opened.ok) throw new Error("session did not open");

  expect(await opened.value.advertisedModels!()).toEqual({
    ok: true,
    value: [
      {
        modelId: "claude-x",
        displayName: "Claude X",
        isDefault: true,
        contextWindow: 200000,
        capabilities: ["tools", "vision"],
        reasoningEfforts: ["high"],
      },
      {
        modelId: "claude-y",
        isDefault: false,
        capabilities: ["tools", "vision"],
        reasoningEfforts: ["low", "high"],
      },
    ],
  });
  expect(await opened.value.currentModel!()).toEqual({
    ok: true,
    value: { modelId: "claude-y", isDefault: false, capabilities: [], reasoningEfforts: [] },
  });
});

test("currentModel maps null and session reads map refusals as probe failures", async () => {
  const none = fakeSession({ current: null });
  const empty = await discovered({ openSession: async () => none.session });
  const emptyOpened = await empty.port.openSession({ target: TARGET });
  if (!emptyOpened.ok) throw new Error("session did not open");
  expect(await emptyOpened.value.currentModel!()).toEqual({ ok: true, value: null });

  const broken = fakeSession({
    modelsError: { code: "INTERNAL", message: "/private/path pid 4242" },
    currentError: { code: "HANDLE_CLOSED", message: "/private/path pid 4242" },
  });
  const failed = await discovered({ openSession: async () => broken.session });
  const failedOpened = await failed.port.openSession({ target: TARGET });
  if (!failedOpened.ok) throw new Error("session did not open");
  expectRefusal(await failedOpened.value.advertisedModels!(), "PROBE_FAILED");
  expectRefusal(await failedOpened.value.currentModel!(), "PROBE_FAILED");
});

test("a status failed frame maps to a status frame without escalating the turn", async () => {
  const frames: FrameView[] = [{ kind: "status", seq: 1, message: "failed" }];
  const created = fakeSession({ frames, outcome: { stop: { reason: "end_turn" } } });
  const { port } = await discovered({ openSession: async () => created.session });
  const opened = await port.openSession({ target: TARGET });
  if (!opened.ok) throw new Error("session did not open");

  const seen: ExternalBrainFrame[] = [];
  expect(await opened.value.turn("hello", (frame) => seen.push(frame))).toEqual({ ok: true, value: undefined });
  expect(seen).toEqual([
    { kind: "status", status: "failed" },
    { kind: "status", status: "end_turn" },
  ]);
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
      usage: {
        inputTokens: 11,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        outputTokens: 7,
        reasoningTokens: null,
        costUsd: null,
        contextWindowUsed: null,
        contextWindowSize: null,
      },
    },
  ]);
});

test("turn passes structured tool_call_update fields and defaults status", async () => {
  const frames: FrameView[] = [
    {
      kind: "tool_call_update",
      seq: 1,
      id: "call-1",
      output: "failed",
      status: "failed",
      isError: true,
      exitCode: 2,
      diff: "@@ -1 +1 @@",
    },
    { kind: "tool_call_update", seq: 2, id: "call-2", output: "ok" },
    {
      kind: "tool_call_update",
      seq: 3,
      id: "call-3",
      output: "partial",
      status: "running",
      isError: null,
      exitCode: null,
      diff: null,
    },
  ];
  const created = fakeSession({ frames, outcome: { stop: { reason: "end_turn" } } });
  const { port } = await discovered({ openSession: async () => created.session });
  const opened = await port.openSession({ target: TARGET });
  if (!opened.ok) throw new Error("session did not open");

  const seen: ExternalBrainFrame[] = [];
  expect(await opened.value.turn("hello", (frame) => seen.push(frame))).toEqual({
    ok: true,
    value: undefined,
  });
  expect(seen).toEqual([
    {
      kind: "tool_call_update",
      callId: "call-1",
      status: "failed",
      output: "failed",
      isError: true,
      exitCode: 2,
      diff: "@@ -1 +1 @@",
    },
    { kind: "tool_call_update", callId: "call-2", status: "completed", output: "ok" },
    { kind: "tool_call_update", callId: "call-3", status: "running", output: "partial" },
    { kind: "status", status: "end_turn" },
  ]);
});

test("turn maps all eight UsageView fields with honest nulls", async () => {
  const created = fakeSession({
    outcome: {
      stop: { reason: "end_turn" },
      usage: {
        inputTokens: 10,
        outputTokens: 20,
        cacheReadTokens: 3,
        cacheWriteTokens: 4,
        reasoningTokens: 5,
        costUsd: 0.25,
        contextWindowUsed: 100,
        contextWindowSize: 200000,
      },
    },
  });
  const { port } = await discovered({ openSession: async () => created.session });
  const opened = await port.openSession({ target: TARGET });
  if (!opened.ok) throw new Error("session did not open");

  const seen: ExternalBrainFrame[] = [];
  expect(await opened.value.turn("hello", (frame) => seen.push(frame))).toEqual({
    ok: true,
    value: undefined,
  });
  expect(seen).toEqual([
    {
      kind: "status",
      status: "end_turn",
      usage: {
        inputTokens: 10,
        cacheReadTokens: 3,
        cacheWriteTokens: 4,
        outputTokens: 20,
        reasoningTokens: 5,
        costUsd: 0.25,
        contextWindowUsed: 100,
        contextWindowSize: 200000,
      },
    },
  ]);
});

test("resumeToken exposes the native token or null", async () => {
  const withToken = fakeSession({ resumeToken: "resume-token-1" });
  const first = await discovered({ openSession: async () => withToken.session });
  const opened = await first.port.openSession({ target: TARGET });
  if (!opened.ok) throw new Error("session did not open");
  expect(opened.value.resumeToken?.()).toBe("resume-token-1");

  const withoutToken = fakeSession({ resumeToken: null });
  const second = await discovered({ openSession: async () => withoutToken.session });
  const openedNull = await second.port.openSession({ target: TARGET });
  if (!openedNull.ok) throw new Error("session did not open");
  expect(openedNull.value.resumeToken?.()).toBeNull();
});

test("steer sends prompts and maps refusals like turn failures", async () => {
  const created = fakeSession();
  const { port } = await discovered({ openSession: async () => created.session });
  const opened = await port.openSession({ target: TARGET });
  if (!opened.ok) throw new Error("session did not open");
  expect(await opened.value.steer?.("focus on tests")).toEqual({ ok: true, value: { sent: true } });
  expect(created.steerPrompts).toEqual(["focus on tests"]);

  const refused = fakeSession({
    steerError: {
      code: "QUOTA_EXCEEDED",
      message: "/Users/example/private pid 424242",
      promptDispatched: true,
    },
  });
  const refusedPort = await discovered({ openSession: async () => refused.session });
  const refusedOpened = await refusedPort.port.openSession({ target: TARGET });
  if (!refusedOpened.ok) throw new Error("session did not open");
  expect(await refusedOpened.value.steer?.("more")).toEqual({
    ok: false,
    code: "QUOTA_EXCEEDED",
    message: "The external harness quota is exceeded.",
    promptDispatched: true,
    retryable: false,
  });

  const opaque = fakeSession({ steerError: new Error("/Users/example/private pid 424242") });
  const opaquePort = await discovered({ openSession: async () => opaque.session });
  const opaqueOpened = await opaquePort.port.openSession({ target: TARGET });
  if (!opaqueOpened.ok) throw new Error("session did not open");
  expect(await opaqueOpened.value.steer?.("more")).toEqual({
    ok: false,
    code: "PROVIDER_FAILED",
    message: "The external harness provider failed.",
    retryable: true,
  });
});

test("new refusal codes map directly and preserve exact promptDispatched", async () => {
  const created = fakeSession();
  let thrown: unknown;
  created.session.turn = async () => {
    throw thrown;
  };
  const { port } = await discovered({ openSession: async () => created.session });
  const opened = await port.openSession({ target: TARGET });
  if (!opened.ok) throw new Error("session did not open");

  const direct: readonly RefusalCode[] = [
    "RATE_LIMITED",
    "QUOTA_EXCEEDED",
    "MODEL_NOT_FOUND",
    "CONTEXT_OVERFLOW",
  ];
  for (const code of direct) {
    for (const promptDispatched of [true, false]) {
      thrown = { code, message: "/Users/example/private pid 424242", promptDispatched };
      const result = await opened.value.turn("hello", () => {});
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.code).toBe(code);
      expect(result.promptDispatched).toBe(promptDispatched);
      expect(result.retryable).toBe(RETRYABLE[result.code]);
      expect(result.message).not.toContain("/");
      expect(result.message).not.toContain("pid");
    }
  }

  thrown = new Error("/Users/example/private pid 424242");
  const opaque = await opened.value.turn("hello", () => {});
  expectRefusal(opaque, "PROVIDER_FAILED");
  if (!opaque.ok) {
    expect(opaque.retryable).toBe(true);
    expect("promptDispatched" in opaque).toBe(false);
  }
});

test("retryable follows the refusal code table for every agents-hub code", async () => {
  let thrown: unknown;
  const fake = fakeHub({
    probeFor: async () => {
      throw thrown;
    },
  });
  const port = createAgentsHubBrainPort(fake.hub);
  expect((await port.discover()).ok).toBe(true);

  for (const code of AgentsHub.refusalCodes()) {
    thrown = { code, message: "/Users/example/private pid 424242", promptDispatched: true };
    const result = await port.probe(TARGET);
    expectRefusal(result, PROBE_MAPPING[code]);
    if (result.ok) continue;
    expect(result.retryable).toBe(RETRYABLE[result.code]);
    expect(result.promptDispatched).toBe(true);
  }

  thrown = new Error("/Users/example/private pid 424242");
  const opaque = await port.probe(TARGET);
  expectRefusal(opaque, "PROBE_FAILED");
  if (!opaque.ok) {
    expect(opaque.retryable).toBe(false);
    expect("promptDispatched" in opaque).toBe(false);
  }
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
  const cases: readonly { treeExit: TreeExit | "unknown"; expected: ExternalBrainReclaimProof["treeState"] }[] = [
    { treeExit: "gone", expected: "gone" },
    { treeExit: "zombies_only", expected: "gone" },
    { treeExit: "alive", expected: "alive" },
    { treeExit: "unverified", expected: "unverified" },
    { treeExit: "unknown", expected: "unverified" },
  ];
  for (const entry of cases) {
    const created = fakeSession({ proof: proof({ treeExit: entry.treeExit as TreeExit }) });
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

test("turn maps a plan frame to a status frame preserving plan text", async () => {
  const planText = "1. Inspect lockfiles\n2. Adapt FrameView::Plan";
  const frames: FrameView[] = [{ kind: "plan", seq: 1, text: planText }];
  const created = fakeSession({ frames, outcome: { stop: { reason: "end_turn" } } });
  const { port } = await discovered({ openSession: async () => created.session });
  const opened = await port.openSession({ target: TARGET });
  if (!opened.ok) throw new Error("session did not open");

  const seen: ExternalBrainFrame[] = [];
  expect(await opened.value.turn("plan please", (frame) => seen.push(frame))).toEqual({
    ok: true,
    value: undefined,
  });
  expect(seen).toEqual([
    { kind: "status", status: "plan", detail: planText },
    { kind: "status", status: "end_turn" },
  ]);
});

test("discover forwards optional loginShell to the underlying hub", async () => {
  const fake = fakeHub();
  const port = createAgentsHubBrainPort(fake.hub);

  expect((await port.discover()).ok).toBe(true);
  expect((await port.discover({ loginShell: true })).ok).toBe(true);
  expect((await port.discover({ loginShell: false })).ok).toBe(true);
  expect((await port.discover({})).ok).toBe(true);

  expect(fake.calls.discoverOptions).toEqual([
    undefined,
    { loginShell: true },
    { loginShell: false },
    undefined,
  ]);
});

test("overlapping discover calls serialize without concurrent runs and return snapshot copies", async () => {
  type Deferred<T> = {
    readonly promise: Promise<T>;
    readonly resolve: (value: T) => void;
    readonly reject: (reason: unknown) => void;
  };
  const defer = <T>(): Deferred<T> => {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  const gates: Deferred<DiscoveryView>[] = [];
  const callOrder: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fake = fakeHub({
    discovery: async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const gate = defer<DiscoveryView>();
      gates.push(gate);
      try {
        return await gate.promise;
      } finally {
        inFlight -= 1;
      }
    },
  });
  const baseDiscover = fake.hub.discover;
  fake.hub.discover = async (opts) => {
    callOrder.push(
      opts?.loginShell === undefined ? "default" : opts.loginShell ? "login:true" : "login:false",
    );
    return baseDiscover(opts);
  };

  const port = createAgentsHubBrainPort(fake.hub);
  const pDefault = port.discover();
  const pLoginTrue = port.discover({ loginShell: true });
  const pLoginFalse = port.discover({ loginShell: false });

  // Only the first discover call should have started; both loginShell calls wait.
  expect(callOrder).toEqual(["default"]);
  expect(inFlight).toBe(1);

  const makeView = (entry: string, handle: string): DiscoveryView =>
    discovery({
      runtimes: [{ handle, entry }],
      adaptations: [adaptation(entry, ["agentic"])],
    });

  // Fail the first call: waiting loginShell calls still serialize strictly one at a time.
  gates[0]!.reject(new Error("transient /secret pid 999"));
  for (let i = 0; i < 10 && gates.length < 2; i += 1) {
    await Promise.resolve();
  }
  expect(inFlight).toBe(1);
  expect(gates).toHaveLength(2);

  // While the second (login:true) call is running, a default discover() coalesces onto it.
  const pCoalesced = port.discover();
  await Promise.resolve();
  expect(gates).toHaveLength(2);
  expect(inFlight).toBe(1);

  gates[1]!.resolve(makeView("claude", HANDLE));
  for (let i = 0; i < 10 && gates.length < 3; i += 1) {
    await Promise.resolve();
  }
  expect(inFlight).toBe(1);
  expect(gates).toHaveLength(3);

  gates[2]!.resolve(makeView("codex", OTHER_HANDLE));

  const [rDefault, rLoginTrue, rLoginFalse, rCoalesced] = await Promise.all([
    pDefault,
    pLoginTrue,
    pLoginFalse,
    pCoalesced,
  ]);
  expect(maxInFlight).toBe(1);
  expect(callOrder).toEqual(["default", "login:true", "login:false"]);
  expectRefusal(rDefault, "PROBE_FAILED");
  expect(rLoginTrue.ok).toBe(true);
  expect(rCoalesced.ok).toBe(true);
  expect(rLoginFalse).toEqual({
    ok: true,
    value: [{ id: "codex", executable: "codex", catalogTier: "unavailable" }],
  });

  // Coalesced callers receive distinct snapshot copies, and mutating one must not affect the other.
  if (rLoginTrue.ok && rCoalesced.ok) {
    expect(rLoginTrue.value).not.toBe(rCoalesced.value);
    (rLoginTrue.value as ExternalBrainTarget[]).pop();
    expect(rCoalesced.value).toEqual([
      { id: "claude", executable: "claude", catalogTier: "unavailable" },
    ]);
  }
  expect(fake.calls.discover()).toBe(3);
});

test("disposed handle HANDLE_CLOSED refusal maps cleanly without leaking host details", async () => {
  const leak = {
    code: "HANDLE_CLOSED",
    message: "/Users/example/.secret/token pid 98765",
    promptDispatched: false,
  };
  expect(AgentsHub.parseRefusal(leak)).toMatchObject({
    code: "HANDLE_CLOSED",
    promptDispatched: false,
  });

  const closedHub = fakeHub({
    discovery: async () => {
      throw leak;
    },
  });
  expectRefusal(await createAgentsHubBrainPort(closedHub.hub).discover(), "PROBE_FAILED");

  const closedSession = fakeSession();
  closedSession.session.turn = async () => {
    throw leak;
  };
  const { port } = await discovered({ openSession: async () => closedSession.session });
  const opened = await port.openSession({ target: TARGET });
  if (!opened.ok) throw new Error("session did not open");
  expectRefusal(await opened.value.turn("after dispose", () => {}), "PROVIDER_FAILED");
});

interface CompactionFakeOptions {
  readonly reply?: (prompt: string) => readonly ExternalBrainFrame[];
  readonly openFailure?: {
    readonly ok: false;
    readonly code: ExternalBrainRefusalCode;
    readonly message: string;
  };
  readonly pending?: boolean;
}

function compactionFake(options: CompactionFakeOptions = {}) {
  const prompts: string[] = [];
  const openRequests: ExternalBrainOpenRequest[] = [];
  let opened = 0;
  let closed = 0;
  let cancelled = 0;
  const port: ExternalBrainPort = {
    discover: async () => ({ ok: true, value: [TARGET] }),
    probe: async () => ({ ok: true, value: undefined }),
    async openSession(request) {
      openRequests.push(request);
      if (options.openFailure !== undefined) return options.openFailure;
      opened += 1;
      const session: ExternalBrainSession = {
        pgid: null,
        async turn(prompt, onFrame, signal) {
          prompts.push(prompt);
          if (options.pending === true) {
            return await new Promise<ExternalBrainResult<void>>((resolve) => {
              const settle = () => resolve({ ok: false, code: "CANCELLED", message: "cancelled" });
              if (signal?.aborted === true) settle();
              else signal?.addEventListener("abort", settle, { once: true });
            });
          }
          for (const frame of options.reply?.(prompt) ?? []) onFrame(frame);
          return { ok: true, value: undefined };
        },
        cancel() {
          cancelled += 1;
        },
        async close() {
          closed += 1;
          return { pgid: null, treeState: "gone" };
        },
      };
      return { ok: true, value: session };
    },
  };
  return {
    port,
    prompts,
    openRequests,
    opened: () => opened,
    closed: () => closed,
    cancelled: () => cancelled,
  };
}

function handoffDb(): LeaseDb {
  const connection = openStore(":memory:");
  const db: LeaseDb = { path: ":memory:", connection, close: () => connection.close() };
  ensureHandoffHeaderSchema(db);
  return db;
}

test("createDefaultHandoffCompactor runs a low-effort background session, truncates to maxBytes, and closes", async () => {
  const fake = compactionFake({
    reply: () => [
      { kind: "thought", text: "internal reasoning" },
      { kind: "text", text: "  HEADER " },
      { kind: "text", text: `${"BODY🚀".repeat(20)}  ` },
    ],
  });
  const compact = createDefaultHandoffCompactor({ brain: fake.port, target: TARGET });
  const result = await compact({
    sessionKey: "factory-1",
    previousHeader: "PREVIOUS-HEADER",
    transcript: "TRANSCRIPT-MARKER",
    maxBytes: 32,
    reasoningBudget: "low",
  });

  expect(result).toBe(truncateUtf8Bytes(`HEADER ${"BODY🚀".repeat(20)}`, 32));
  expect(result).not.toContain("internal reasoning");
  expect(fake.openRequests).toEqual([{ target: TARGET, reasoningBudget: "low" }]);
  expect(fake.prompts).toHaveLength(1);
  const prompt = fake.prompts[0] ?? "";
  expect(prompt).toContain("PREVIOUS-HEADER");
  expect(prompt).toContain("TRANSCRIPT-MARKER");
  expect(prompt).toContain("low-effort");
  expect(prompt).toContain("32 UTF-8 bytes");
  expect(prompt).toContain("constraints, decisions, file paths, TODOs, failures, and open questions");
  expect(fake.opened()).toBe(1);
  expect(fake.closed()).toBe(1);
  expect(fake.cancelled()).toBe(0);
});

test("createDefaultHandoffCompactor falls back deterministically on empty reply and open failure", async () => {
  const empty = compactionFake({ reply: () => [{ kind: "text", text: "   " }] });
  const compactEmpty = createDefaultHandoffCompactor({ brain: empty.port, target: TARGET });
  const emptyResult = await compactEmpty({
    sessionKey: "factory-1",
    previousHeader: "PREVIOUS",
    transcript: "TRANSCRIPT",
    maxBytes: 10,
    reasoningBudget: "low",
  });
  expect(emptyResult).toBe("PREV\nTRANS");
  expect(empty.closed()).toBe(1);

  const refused = compactionFake({
    openFailure: { ok: false, code: "PROVIDER_FAILED", message: "provider unavailable" },
  });
  const compactRefused = createDefaultHandoffCompactor({ brain: refused.port, target: TARGET });
  const refusedResult = await compactRefused({
    sessionKey: "factory-1",
    previousHeader: null,
    transcript: "TRANSCRIPT-ONLY",
    maxBytes: 8,
    reasoningBudget: "low",
  });
  expect(refusedResult).toBe(truncateUtf8Bytes("TRANSCRIPT-ONLY", 8));
  expect(refused.openRequests).toEqual([{ target: TARGET, reasoningBudget: "low" }]);
  expect(refused.opened()).toBe(0);
  expect(refused.closed()).toBe(0);
});

test("createDefaultHandoffCompactor cancels, falls back, and closes on timeout", async () => {
  const fake = compactionFake({ pending: true });
  const compact = createDefaultHandoffCompactor({ brain: fake.port, target: TARGET, timeoutMs: 10 });
  const result = await compact({
    sessionKey: "factory-1",
    previousHeader: "PREVIOUS",
    transcript: "TRANSCRIPT",
    maxBytes: 12,
    reasoningBudget: "low",
  });
  expect(result).toBe("PREVI\nTRANSC");
  expect(fake.opened()).toBe(1);
  expect(fake.cancelled()).toBeGreaterThanOrEqual(1);
  expect(fake.closed()).toBe(1);
});

const RECALL_CONSTRAINTS = [
  "C01: never drop factoryId from turn admission",
  "C02: keep handoff_headers revision monotonic",
  "C03: cap every header at 4,096 UTF-8 bytes",
  "C04: preserve file paths like apps/desktop/src/handoff.ts",
  "C05: keep TODOs for next segment injection",
  "C06: report failures without leaking host paths",
  "C07: leave open questions explicit in the header",
  "C08: decide low reasoning budget for compaction",
  "C09: never block the active turn on compaction",
  "C10: close background session after every round",
] as const;

function recallOf(headerText: string): number {
  return (
    RECALL_CONSTRAINTS.filter((constraint) => headerText.includes(constraint)).length /
    RECALL_CONSTRAINTS.length
  );
}

function headerAndTranscript(prompt: string): { readonly header: string; readonly transcript: string } {
  const headerMarker = "Previous handoff header:\n";
  const transcriptMarker = "\n\nTranscript:\n";
  const start = prompt.indexOf(headerMarker);
  const end = prompt.indexOf(transcriptMarker);
  if (start < 0 || end < 0 || end < start) return { header: "", transcript: "" };
  return {
    header: prompt.slice(start + headerMarker.length, end),
    transcript: prompt.slice(end + transcriptMarker.length),
  };
}

function crossSegmentFake(options: { readonly drop?: readonly string[] } = {}) {
  return compactionFake({
    reply: (prompt) => {
      const round = /Round (\d+) transcript/.exec(prompt)?.[1] ?? "?";
      const { header, transcript } = headerAndTranscript(prompt);
      // Echo constraints ONLY from the injected previous header plus the current transcript.
      const kept = RECALL_CONSTRAINTS.filter(
        (constraint) =>
          !(options.drop ?? []).includes(constraint) &&
          (header.includes(constraint) || transcript.includes(constraint)),
      );
      return [{ kind: "text", text: `Round ${round} handoff summary.\n${kept.join("\n")}` }];
    },
  });
}

test("createDefaultHandoffCompactor preserves all constraints across 15 cross-segment rounds", async () => {
  const db = handoffDb();
  try {
    const fake = crossSegmentFake();
    const compactor = createHandoffCompactor({
      db,
      compact: createDefaultHandoffCompactor({ brain: fake.port, target: TARGET }),
      now: () => 1_000,
    });
    const sessionKey = "factory-recall";
    let recall = 0;
    let previousHeaderInjected = 0;
    for (let round = 1; round <= 15; round += 1) {
      // Constraints appear ONLY in round 1; later rounds carry fresh material without them.
      const transcript =
        round === 1
          ? [
              `Round ${round} transcript.`,
              ...RECALL_CONSTRAINTS,
              "TODO: verify header injection on the next segment.",
            ].join("\n")
          : [
              `Round ${round} transcript.`,
              `Fresh status note for round ${round}.`,
              `TODO: follow up on round ${round} note.`,
            ].join("\n");
      expect(
        compactor.maybeCompact({
          sessionKey,
          projectedBytes: HANDOFF_SOFT_THRESHOLD_BYTES + round,
          transcript,
          sourceSequence: round,
        }),
      ).toBe(true);
      await compactor.waitForIdle();
      const record = loadHandoffHeader(db, sessionKey);
      expect(record).not.toBeNull();
      if (record === null) return;
      expect(record.bytes).toBeLessThanOrEqual(HANDOFF_MAX_BYTES);
      expect(record.sourceSequence).toBe(round);
      recall = recallOf(record.headerText);
      expect(recall).toBeGreaterThanOrEqual(0.9);
      if (round > 1) {
        const prompt = fake.prompts[fake.prompts.length - 1] ?? "";
        const { header } = headerAndTranscript(prompt);
        expect(header).toContain(`Round ${round - 1} handoff summary.`);
        expect(RECALL_CONSTRAINTS.filter((constraint) => header.includes(constraint))).toHaveLength(10);
        previousHeaderInjected += 1;
      }
    }
    const final = loadHandoffHeader(db, sessionKey);
    expect(final).not.toBeNull();
    expect(recallOf(final!.headerText)).toBeGreaterThanOrEqual(0.9);
    expect(final!.headerText).not.toContain("Round 1 transcript");
    expect(previousHeaderInjected).toBe(14);
    expect(recall).toBe(1);
    expect(fake.opened()).toBe(15);
    expect(fake.closed()).toBe(15);
    expect(
      fake.openRequests.every(
        (request) => request.target === TARGET && request.reasoningBudget === "low",
      ),
    ).toBe(true);
  } finally {
    db.close();
  }
});

test("15-round recall measurement detects dropped constraints and fails when previousHeader is ignored", async () => {
  const fullHeader = `Round 15 handoff summary.\n${RECALL_CONSTRAINTS.join("\n")}`;
  expect(recallOf(fullHeader)).toBe(1);
  // Losing one constraint is visible; losing two falls below the 0.90 threshold.
  expect(recallOf(`Round 15 handoff summary.\n${RECALL_CONSTRAINTS.slice(0, 9).join("\n")}`)).toBeLessThan(1);
  expect(recallOf(`Round 15 handoff summary.\n${RECALL_CONSTRAINTS.slice(0, 8).join("\n")}`)).toBeLessThan(0.9);

  const db = handoffDb();
  try {
    const lossy = crossSegmentFake({ drop: [RECALL_CONSTRAINTS[8], RECALL_CONSTRAINTS[9]] });
    const compactor = createHandoffCompactor({
      db,
      compact: createDefaultHandoffCompactor({ brain: lossy.port, target: TARGET }),
      now: () => 1_000,
    });
    const sessionKey = "factory-recall-lossy";
    for (let round = 1; round <= 15; round += 1) {
      const transcript =
        round === 1
          ? [`Round ${round} transcript.`, ...RECALL_CONSTRAINTS].join("\n")
          : [`Round ${round} transcript.`, `Fresh status note for round ${round}.`].join("\n");
      expect(
        compactor.maybeCompact({
          sessionKey,
          projectedBytes: HANDOFF_SOFT_THRESHOLD_BYTES + round,
          transcript,
          sourceSequence: round,
        }),
      ).toBe(true);
      await compactor.waitForIdle();
    }
    const final = loadHandoffHeader(db, sessionKey);
    expect(final).not.toBeNull();
    expect(final!.headerText).not.toContain(RECALL_CONSTRAINTS[9]);
    expect(recallOf(final!.headerText)).toBeLessThan(0.9);
  } finally {
    db.close();
  }
});

test("createDefaultHandoffCompactor requests low reasoning effort through the agents-hub brain port contract", async () => {
  const fake = fakeHub({
    openSession: async () =>
      fakeSession({ frames: [{ kind: "text", seq: 1, delta: "COMPACTED-HEADER" }] }).session,
  });
  const port = createAgentsHubBrainPort(fake.hub);
  const found = await port.discover();
  expect(found.ok).toBe(true);
  const compact = createDefaultHandoffCompactor({ brain: port, target: TARGET });
  const result = await compact({
    sessionKey: "factory-1",
    previousHeader: null,
    transcript: "Round 1 transcript.",
    maxBytes: 512,
    reasoningBudget: "low",
  });
  expect(result).toBe("COMPACTED-HEADER");
  expect(fake.calls.listModels).toHaveLength(1);
  expect(fake.calls.openSession).toHaveLength(1);
  expect(fake.calls.openSession[0]?.contract).toEqual({
    profile: "agentic",
    model: { modelId: "claude-x", provider: "anthropic", reasoningEffort: "low" },
  });
});
