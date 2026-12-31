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
  ModelSelectionView,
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
  type HandoffCompactionRequest,
  type HandoffHeaderRecord,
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
  readonly setModelError?: unknown;
  readonly omitSetModel?: boolean;
}

interface FakeSession {
  readonly session: AgentsHubBrainSession;
  readonly turnRequests: TurnRequestView[];
  readonly steerPrompts: readonly string[];
  readonly setModelCalls: readonly ModelSelectionView[];
  readonly cancelCount: () => number;
  readonly closeCount: () => number;
}

function fakeSession(options: FakeSessionOptions = {}): FakeSession {
  const turnRequests: TurnRequestView[] = [];
  const steerPrompts: string[] = [];
  const setModelCalls: ModelSelectionView[] = [];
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
      if (request.signal?.aborted) {
        return { stop: { reason: "cancelled" } };
      }
      if (options.neverSettles) {
        return await new Promise<TurnOutcomeView>((resolve) => {
          request.signal?.addEventListener(
            "abort",
            () => {
              void session.cancel().catch(() => {});
              resolve({ stop: { reason: "cancelled" } });
            },
            { once: true },
          );
        });
      }
      if (gate) {
        const onAbort = () => void session.cancel().catch(() => {});
        request.signal?.addEventListener("abort", onAbort, { once: true });
        try {
          return await gate;
        } finally {
          request.signal?.removeEventListener("abort", onAbort);
        }
      }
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
    ...(options.omitSetModel
      ? {}
      : {
          async setModel(selection: ModelSelectionView) {
            setModelCalls.push(selection);
            if (options.setModelError !== undefined) throw options.setModelError;
          },
        }),
  };
  return {
    session,
    turnRequests,
    steerPrompts,
    setModelCalls,
    cancelCount: () => cancelCount,
    closeCount: () => closeCount,
  };
}

interface FakeHubOptions {
  readonly discovery?: () => Promise<DiscoveryView>;
  readonly probeFor?: (runtime: RuntimeView, profile: SessionProfileView) => Promise<ProbeView>;
  readonly findRuntime?: (entry: string) => Promise<RuntimeView | null>;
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
    readonly findRuntime: string[];
    readonly openSession: { runtime: RuntimeView; contract: ContractView }[];
    readonly listModels: RuntimeView[];
  };
}

function fakeHub(options: FakeHubOptions = {}): FakeHub {
  let discoverCount = 0;
  const discoverOptions: (DiscoveryOptionsView | null | undefined)[] = [];
  const probeCalls: { runtime: RuntimeView; profile: SessionProfileView }[] = [];
  const findCalls: string[] = [];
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
      return { profile } as ProbeView;
    },
    ...(options.findRuntime
      ? {
          async findRuntime(entry: string) {
            findCalls.push(entry);
            return await options.findRuntime!(entry);
          },
        }
      : {}),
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
      findRuntime: findCalls,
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

async function opened(options: FakeHubOptions = {}) {
  const { port, fake } = await discovered(options);
  const result = await port.openSession({ target: TARGET });
  if (!result.ok) throw new Error("session did not open");
  return { port, fake, session: result.value };
}

async function runTurn(
  fakeOptions: FakeSessionOptions = {},
  prompt = "hello",
  signal?: AbortSignal,
) {
  const created = fakeSession(fakeOptions);
  const { session } = await opened({ openSession: async () => created.session });
  const seen: ExternalBrainFrame[] = [];
  const result = await session.turn(prompt, (frame) => seen.push(frame), signal);
  return { created, seen, result };
}

const DIRECT_CODES: Partial<Record<RefusalCode, true>> = {
  NOT_INSTALLED: true,
  HOST_AUTH_UNAVAILABLE: true,
  TIMEOUT: true,
  CANCELLED: true,
  RATE_LIMITED: true,
  QUOTA_EXCEEDED: true,
  MODEL_NOT_FOUND: true,
  CONTEXT_OVERFLOW: true,
};
const UNSUPPORTED_CODES: Partial<Record<RefusalCode, true>> = {
  UNSUPPORTED: true,
  CAPABILITY_UNPROVEN: true,
  UNKNOWN_RUNTIME: true,
  UNTRUSTED_FILE: true,
  INVALID_INPUT: true,
};

function probeMapping(code: RefusalCode): ExternalBrainRefusalCode {
  if (DIRECT_CODES[code]) return code as ExternalBrainRefusalCode;
  return UNSUPPORTED_CODES[code] ? "UNSUPPORTED" : "PROBE_FAILED";
}

function providerMapping(code: RefusalCode): ExternalBrainRefusalCode {
  const mapped = probeMapping(code);
  return mapped === "PROBE_FAILED" ? "PROVIDER_FAILED" : mapped;
}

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

test("discover filters to agentic runtimes with catalogTier and hides failure categories and handles", async () => {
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
        probeFailedReasons: [{ entry: OTHER_ENTRY, reason: "probe_timeout" }],
        untrustedReasons: [{ entry: "dsh", reason: "untrusted_executable" }],
      }),
  });
  const found = await createAgentsHubBrainPort(fake.hub).discover();
  expect(fake.calls.discover()).toBe(1);
  expect(found).toEqual({
    ok: true,
    value: [{ id: ENTRY, executable: ENTRY, catalogTier: "unavailable" }],
  });
  if (!found.ok) return;
  const serialized = JSON.stringify(found.value);
  for (const hidden of ["rt_", HANDLE, duplicate, "/", OTHER_ENTRY, "probe_timeout", "untrusted_executable"]) {
    expect(serialized).not.toContain(hidden);
  }

  const tiers = await createAgentsHubBrainPort(
    fakeHub({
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
    }).hub,
  ).discover();
  expect(tiers).toEqual({
    ok: true,
    value: [
      { id: ENTRY, executable: ENTRY, catalogTier: "catalog" },
      { id: OTHER_ENTRY, executable: OTHER_ENTRY, catalogTier: "session_advertised" },
    ],
  });
});

test("discover maps refusals and non-refusals to constant probe failures", async () => {
  const leak = "/Users/example/.secret/harness pid 4242";
  for (const [thrown, expected] of [
    [{ code: "INTERNAL", message: leak }, "PROBE_FAILED"],
    [{ code: "NOT_INSTALLED", message: leak }, "NOT_INSTALLED"],
    [{ code: "HANDLE_CLOSED", message: leak }, "PROBE_FAILED"],
    [new Error(leak), "PROBE_FAILED"],
  ] as const) {
    const fake = fakeHub({
      discovery: async () => {
        throw thrown;
      },
    });
    expectRefusal(await createAgentsHubBrainPort(fake.hub).discover(), expected);
  }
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

test("every refusal code maps through probe, listModels, openSession and turn", async () => {
  const leak = "/Users/example/private pid 424242";
  let thrown: unknown;
  const failing = fakeHub({
    probeFor: async () => {
      throw thrown;
    },
    listModels: async () => {
      throw thrown;
    },
    openSession: async () => {
      throw thrown;
    },
  });
  const port = createAgentsHubBrainPort(failing.hub);
  expect((await port.discover()).ok).toBe(true);
  const created = fakeSession();
  created.session.turn = async () => {
    throw thrown;
  };
  const { session } = await opened({ openSession: async () => created.session });

  for (const code of AgentsHub.refusalCodes()) {
    for (const promptDispatched of [false, true]) {
      thrown = { code, message: leak, promptDispatched };
      const results = [
        [await port.probe(TARGET), probeMapping(code)],
        [await port.listModels!(TARGET), probeMapping(code)],
        [await port.openSession({ target: TARGET }), providerMapping(code)],
        [await session.turn("hello", () => {}), providerMapping(code)],
      ] as const;
      for (const [result, expected] of results) {
        expectRefusal(result, expected);
        if (result.ok) continue;
        expect(result.retryable).toBe(AgentsHub.refusalRetryable(thrown));
        expect(result.recoveryClass).toBe(AgentsHub.refusalRecoveryClass(thrown));
        expect("trustReason" in result).toBe(false);
        expect(result.promptDispatched).toBe(promptDispatched);
      }
    }
  }

  thrown = new Error(leak);
  for (const [result, expected, retryable] of [
    [await port.probe(TARGET), "PROBE_FAILED", false],
    [await port.listModels!(TARGET), "PROBE_FAILED", false],
    [await port.openSession({ target: TARGET }), "PROVIDER_FAILED", true],
    [await session.turn("hello", () => {}), "PROVIDER_FAILED", true],
  ] as const) {
    expectRefusal(result, expected);
    if (result.ok) continue;
    expect(result.retryable).toBe(retryable);
    expect("recoveryClass" in result).toBe(false);
    expect("trustReason" in result).toBe(false);
    expect("promptDispatched" in result).toBe(false);
  }
});

test("passes through sanitized trustReason only when the refusal carries one", async () => {
  let thrown: unknown;
  const failing = fakeHub({
    probeFor: async () => {
      throw thrown;
    },
  });
  const port = createAgentsHubBrainPort(failing.hub);
  expect((await port.discover()).ok).toBe(true);

  thrown = {
    code: "UNTRUSTED_FILE",
    message: "/Users/example/.secret pid 4242",
    promptDispatched: false,
    trustReason: "world_writable",
  };
  const flagged = await port.probe(TARGET);
  expect(flagged.ok).toBe(false);
  if (!flagged.ok) {
    expect(flagged.code).toBe("UNSUPPORTED");
    expect(flagged.message).toBe("The external harness operation is unsupported.");
    expect(flagged.promptDispatched).toBe(false);
    expect(flagged.retryable).toBe(false);
    expect(flagged.trustReason).toBe("world_writable");
    const serialized = JSON.stringify(flagged);
    expect(serialized).not.toContain("/Users/");
    expect(serialized).not.toContain("4242");
  }

  thrown = { code: "UNTRUSTED_FILE", message: "fixture" };
  const unflagged = await port.probe(TARGET);
  expect(unflagged.ok).toBe(false);
  if (!unflagged.ok) {
    expect(unflagged.code).toBe("UNSUPPORTED");
    expect(unflagged.message).toBe("The external harness operation is unsupported.");
    expect("trustReason" in unflagged).toBe(false);
  }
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

test("findRuntime hits without discover and caches the runtime", async () => {
  const entry = "omp";
  const handle = `rt_${"e".repeat(32)}`;
  const fake = fakeHub({
    findRuntime: async (queried) => (queried === entry ? { handle, entry } : null),
  });
  const port = createAgentsHubBrainPort(fake.hub, {
    mkdir: async () => {},
  });
  const target = { id: entry, executable: entry };

  expect(await port.probe(target)).toEqual({ ok: true, value: undefined });
  expect(fake.calls.findRuntime).toEqual([entry]);
  expect(fake.calls.discover()).toBe(0);
  expect(fake.calls.probeFor[0]?.runtime).toEqual({ handle, entry });

  const opened = await port.openSession({ target, reasoningBudget: "low" });
  expect(opened.ok).toBe(true);
  expect(fake.calls.findRuntime).toEqual([entry]);
  expect(fake.calls.discover()).toBe(0);
  expect(fake.calls.openSession[0]?.runtime).toEqual({ handle, entry });
  expect(fake.calls.openSession[0]?.contract).toEqual({ profile: "agentic", reasoningEffort: "low" });
});

test("findRuntime null or throw falls back to discovery", async () => {
  const nullFake = fakeHub({
    findRuntime: async () => null,
    discovery: async () => agenticDiscovery(),
  });
  const nullPort = createAgentsHubBrainPort(nullFake.hub);
  expect(await nullPort.probe(TARGET)).toEqual({ ok: true, value: undefined });
  expect(nullFake.calls.findRuntime).toEqual([ENTRY]);
  expect(nullFake.calls.discover()).toBe(1);

  const throwingFake = fakeHub({
    findRuntime: async () => {
      throw new Error("fixture lookup failure");
    },
    discovery: async () => agenticDiscovery(),
  });
  const throwingPort = createAgentsHubBrainPort(throwingFake.hub);
  expect(await throwingPort.probe(TARGET)).toEqual({ ok: true, value: undefined });
  expect(throwingFake.calls.findRuntime).toEqual([ENTRY]);
  expect(throwingFake.calls.discover()).toBe(1);
});

test("legacy hub doubles without findRuntime keep lazy discovery behavior", async () => {
  const fake = fakeHub({ discovery: async () => agenticDiscovery() });
  expect("findRuntime" in fake.hub).toBe(false);
  const port = createAgentsHubBrainPort(fake.hub);
  expect(await port.probe(TARGET)).toEqual({ ok: true, value: undefined });
  expect(fake.calls.discover()).toBe(1);
  expect(fake.calls.findRuntime).toHaveLength(0);
});

test("lazy lookups share discovery, refuse unknown targets, and map discovery failures", async () => {
  const entry = "omp";
  const handle = `rt_${"d".repeat(32)}`;
  const fake = fakeHub({
    discovery: async () =>
      discovery({
        runtimes: [{ handle, entry }],
        adaptations: [adaptation(entry, ["agentic"])],
      }),
  });
  const target = { id: entry, executable: entry };
  const port = createAgentsHubBrainPort(fake.hub);
  const results = await Promise.all([
    port.probe(target),
    port.listModels!(target),
    port.probe(target),
  ]);
  expect(results.every((result) => result.ok)).toBe(true);
  expect(fake.calls.discover()).toBe(1);

  const unknown = fakeHub();
  const unknownPort = createAgentsHubBrainPort(unknown.hub);
  expectRefusal(await unknownPort.probe({ id: "missing", executable: "missing" }), "UNSUPPORTED");
  expect(unknown.calls.discover()).toBe(1);
  expectRefusal(await unknownPort.listModels!({ id: "missing", executable: "missing" }), "UNSUPPORTED");
  expect(unknown.calls.discover()).toBe(2);
  expect(unknown.calls.probeFor).toHaveLength(0);
  expect(unknown.calls.listModels).toHaveLength(0);

  const makePort = () =>
    createAgentsHubBrainPort(
      fakeHub({
        discovery: async () => {
          throw new Error("/Users/example/.secret/harness pid 4242");
        },
      }).hub,
    );
  expectRefusal(await makePort().probe(target), "PROBE_FAILED");
  expectRefusal(await makePort().listModels!(target), "PROBE_FAILED");
  expectRefusal(await makePort().openSession({ target }), "PROVIDER_FAILED");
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
          id: "anthropic", kind: "real", displayName: "Anthropic", isDefault: true,
          models: [{
            modelId: "claude-x", displayName: "Claude X", isDefault: true,
            contextWindow: 200000, capabilities: ["tools", "vision"], reasoningEfforts: ["high"],
          }],
        },
        {
          id: "managed", kind: "host_managed", isDefault: false,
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
  const { session } = await opened({ openSession: async () => created.session });

  expect(await session.advertisedModels!()).toEqual({
    ok: true,
    value: [
      {
        modelId: "claude-x", displayName: "Claude X", isDefault: true,
        contextWindow: 200000, capabilities: ["tools", "vision"], reasoningEfforts: ["high"],
      },
      {
        modelId: "claude-y", isDefault: false,
        capabilities: ["tools", "vision"], reasoningEfforts: ["low", "high"],
      },
    ],
  });
  expect(await session.currentModel!()).toEqual({
    ok: true,
    value: { modelId: "claude-y", isDefault: false, capabilities: [], reasoningEfforts: [] },
  });
});

test("currentModel maps null and session reads map refusals as probe failures", async () => {
  const none = fakeSession({ current: null });
  const empty = await opened({ openSession: async () => none.session });
  expect(await empty.session.currentModel!()).toEqual({ ok: true, value: null });

  const broken = fakeSession({
    modelsError: { code: "INTERNAL", message: "/private/path pid 4242" },
    currentError: { code: "HANDLE_CLOSED", message: "/private/path pid 4242" },
  });
  const failed = await opened({ openSession: async () => broken.session });
  expectRefusal(await failed.session.advertisedModels!(), "PROBE_FAILED");
  expectRefusal(await failed.session.currentModel!(), "PROBE_FAILED");
});

const PLAN_TEXT = "1. Inspect lockfiles\n2. Adapt FrameView::Plan";

test("turn maps every frame kind, structured tool_call_update fields and plan text with usage", async () => {
  const frames: FrameView[] = [
    { kind: "text", seq: 1, delta: "hi" },
    { kind: "thought", seq: 2, delta: "hmm" },
    { kind: "tool_call", seq: 3, id: "call-1", name: "read", input: { path: "fixture" } },
    { kind: "tool_call_update", seq: 4, id: "call-1", output: "done" },
    {
      kind: "tool_call_update",
      seq: 5,
      id: "call-2",
      output: "failed",
      status: "failed",
      isError: true,
      exitCode: 2,
      diff: "@@ -1 +1 @@",
    },
    {
      kind: "tool_call_update",
      seq: 6,
      id: "call-3",
      output: "partial",
      status: "running",
      isError: null,
      exitCode: null,
      diff: null,
    },
    { kind: "status", seq: 7, message: "running" },
    { kind: "status", seq: 8, message: "failed" },
    { kind: "plan", seq: 9, text: PLAN_TEXT },
  ];
  const { created, seen, result } = await runTurn({
    frames,
    outcome: { stop: { reason: "end_turn" }, usage: { inputTokens: 11, outputTokens: 7 } },
  });
  expect(result).toEqual({ ok: true, value: undefined });
  expect(created.turnRequests).toEqual([{ prompt: "hello" }]);
  expect(seen).toEqual([
    { kind: "text", text: "hi" },
    { kind: "thought", text: "hmm" },
    { kind: "tool_call", callId: "call-1", name: "read", input: { path: "fixture" } },
    { kind: "tool_call_update", callId: "call-1", status: "completed", output: "done" },
    {
      kind: "tool_call_update",
      callId: "call-2",
      status: "failed",
      output: "failed",
      isError: true,
      exitCode: 2,
      diff: "@@ -1 +1 @@",
    },
    { kind: "tool_call_update", callId: "call-3", status: "running", output: "partial" },
    { kind: "status", status: "running" },
    { kind: "status", status: "failed" },
    { kind: "status", status: "plan", detail: PLAN_TEXT },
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

test("turn maps all eight UsageView fields with honest nulls", async () => {
  const { seen, result } = await runTurn({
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
  expect(result).toEqual({ ok: true, value: undefined });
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

test("mid-turn usage frames emit no extra status frame and preserve outcome.usage once", async () => {
  const frames: FrameView[] = [
    { kind: "text", seq: 1, delta: "start" },
    { kind: "usage", seq: 2, usage: { inputTokens: 100, outputTokens: 20 } },
    { kind: "thought", seq: 3, delta: "thinking" },
    { kind: "usage", seq: 4, usage: { inputTokens: 150, outputTokens: 40, costUsd: 0.05 } },
    { kind: "text", seq: 5, delta: "done" },
  ];
  const { seen, result } = await runTurn({
    frames,
    outcome: {
      stop: { reason: "end_turn" },
      usage: { inputTokens: 200, outputTokens: 60, costUsd: 0.1 },
    },
  });
  expect(result).toEqual({ ok: true, value: undefined });
  expect(seen).toEqual([
    { kind: "text", text: "start" },
    { kind: "thought", text: "thinking" },
    { kind: "text", text: "done" },
    {
      kind: "status",
      status: "end_turn",
      usage: {
        inputTokens: 200,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        outputTokens: 60,
        reasoningTokens: null,
        costUsd: 0.1,
        contextWindowUsed: null,
        contextWindowSize: null,
      },
    },
  ]);
  expect(seen.filter((frame) => frame.kind === "status")).toHaveLength(1);
});

test("mid-turn usage frames attach the latest snapshot to the trailing status when outcome.usage is absent or null", async () => {
  const frames: FrameView[] = [
    { kind: "text", seq: 1, delta: "hi" },
    { kind: "usage", seq: 2, usage: { inputTokens: 10, outputTokens: 5 } },
    {
      kind: "usage",
      seq: 3,
      usage: {
        inputTokens: 42,
        outputTokens: 18,
        cacheReadTokens: 7,
        reasoningTokens: 3,
        contextWindowUsed: 60,
        contextWindowSize: 1000,
      },
    },
  ];
  const expected = [
    { kind: "text", text: "hi" },
    {
      kind: "status",
      status: "end_turn",
      usage: {
        inputTokens: 42,
        cacheReadTokens: 7,
        cacheWriteTokens: null,
        outputTokens: 18,
        reasoningTokens: 3,
        costUsd: null,
        contextWindowUsed: 60,
        contextWindowSize: 1000,
      },
    },
  ];

  for (const outcome of [
    { stop: { reason: "end_turn" as const } },
    { stop: { reason: "end_turn" as const }, usage: null },
  ]) {
    const { seen, result } = await runTurn({ frames, outcome });
    expect(result).toEqual({ ok: true, value: undefined });
    expect(seen).toEqual(expected);
    expect(seen.filter((frame) => frame.kind === "status")).toHaveLength(1);
  }
});

test("resumeToken exposes the native token or null", async () => {
  for (const token of ["resume-token-1", null]) {
    const created = fakeSession({ resumeToken: token });
    const { session } = await opened({ openSession: async () => created.session });
    expect(session.resumeToken?.()).toBe(token);
  }
});

test("steer sends prompts and maps refusals like turn failures", async () => {
  const created = fakeSession();
  const { session } = await opened({ openSession: async () => created.session });
  expect(await session.steer?.("focus on tests")).toEqual({ ok: true, value: { sent: true } });
  expect(created.steerPrompts).toEqual(["focus on tests"]);

  const refused = fakeSession({
    steerError: {
      code: "QUOTA_EXCEEDED",
      message: "/Users/example/private pid 424242",
      promptDispatched: true,
    },
  });
  const refusedOpened = await opened({ openSession: async () => refused.session });
  expect(await refusedOpened.session.steer?.("more")).toEqual({
    ok: false,
    code: "QUOTA_EXCEEDED",
    message: "The external harness quota is exceeded.",
    promptDispatched: true,
    retryable: false,
    recoveryClass: "external_action",
  });

  const opaque = fakeSession({ steerError: new Error("/Users/example/private pid 424242") });
  const opaqueOpened = await opened({ openSession: async () => opaque.session });
  expect(await opaqueOpened.session.steer?.("more")).toEqual({
    ok: false,
    code: "PROVIDER_FAILED",
    message: "The external harness provider failed.",
    retryable: true,
  });
});

test("turn appends a usage-free status and validates its prompt", async () => {
  const created = fakeSession({ outcome: { stop: { reason: "cancelled" } } });
  const { session } = await opened({ openSession: async () => created.session });
  const seen: ExternalBrainFrame[] = [];
  const result = await session.turn("hello", (frame) => seen.push(frame));
  expect(result).toEqual({ ok: true, value: undefined });
  expect(seen).toEqual([{ kind: "status", status: "cancelled" }]);
  expect("usage" in seen[0]).toBe(false);

  const invalid = await session.turn(42 as unknown as string, () => {});
  expectRefusal(invalid, "INVALID_REQUEST");
  expect(created.turnRequests.length).toBe(1);
});

test("aborting the turn signal cancels the underlying session", async () => {
  const created = fakeSession({ waitForCancel: true });
  const { session } = await opened({ openSession: async () => created.session });

  const controller = new AbortController();
  const seen: ExternalBrainFrame[] = [];
  const pending = session.turn("wait", (frame) => seen.push(frame), controller.signal);
  controller.abort();
  const result = await pending;
  expect(result).toEqual({
    ok: false,
    code: "CANCELLED",
    message: "The external harness operation was cancelled.",
  });
  expect(created.cancelCount()).toBe(1);
  expect(seen).toEqual([]);

  session.cancel();
  expect(created.cancelCount()).toBe(2);
});

test("an aborted signal settles CANCELLED before starting and when native cancel rejects", async () => {
  const preAborted = new AbortController();
  preAborted.abort();
  const untouched = fakeSession();
  const preOpened = await opened({ openSession: async () => untouched.session });

  const preSeen: ExternalBrainFrame[] = [];
  expect(
    await preOpened.session.turn("never", (frame) => preSeen.push(frame), preAborted.signal),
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
  const { session } = await opened({ openSession: async () => stuck.session });

  const controller = new AbortController();
  const seen: ExternalBrainFrame[] = [];
  const pending = session.turn("hang", (frame) => seen.push(frame), controller.signal);
  controller.abort();
  expect(await pending).toEqual({
    ok: false,
    code: "CANCELLED",
    message: "The external harness operation was cancelled.",
  });
  expect(stuck.cancelCount()).toBe(1);
  expect(seen).toEqual([]);
  expect(await session.close()).toEqual({ pgid: null, treeState: "gone" });
  expect(stuck.closeCount()).toBe(1);
});

test("cancel swallows a rejected cancellation call", async () => {
  const created = fakeSession({ cancelError: new Error("/private/cancel pid 99") });
  const { session } = await opened({ openSession: async () => created.session });

  expect(session.cancel()).toBeUndefined();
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
    const { session } = await opened({ openSession: async () => created.session });
    expect(await session.close()).toEqual({ pgid: null, treeState: entry.expected });
    expect(created.closeCount()).toBe(1);
  }

  const broken = fakeSession({
    closeError: { code: "RECLAIM_UNVERIFIED", message: "/private/path pid 4242" },
  });
  const { session } = await opened({ openSession: async () => broken.session });
  expect(await session.close()).toEqual({ pgid: null, treeState: "unverified" });
});

test("discover forwards optional loginShell to the underlying hub", async () => {
  const fake = fakeHub();
  const port = createAgentsHubBrainPort(fake.hub);
  for (const input of [undefined, { loginShell: true }, { loginShell: false }, {}]) {
    expect((await port.discover(input)).ok).toBe(true);
  }
  expect(fake.calls.discoverOptions).toEqual([
    undefined,
    { loginShell: true },
    { loginShell: false },
    undefined,
  ]);
});

test("overlapping discover calls serialize without concurrent runs and return snapshot copies", async () => {
  interface Gate {
    readonly promise: Promise<DiscoveryView>;
    readonly resolve: (value: DiscoveryView) => void;
    readonly reject: (reason: unknown) => void;
  }
  const gates: Gate[] = [];
  const callOrder: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fake = fakeHub({
    discovery: async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      let resolve!: (value: DiscoveryView) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<DiscoveryView>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      gates.push({ promise, resolve, reject });
      try {
        return await promise;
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
  const flushGates = async (count: number) => {
    for (let i = 0; i < 10 && gates.length < count; i += 1) await Promise.resolve();
  };

  // Fail the first call: waiting loginShell calls still serialize strictly one at a time.
  gates[0]!.reject(new Error("transient /secret pid 999"));
  await flushGates(2);
  expect(inFlight).toBe(1);
  expect(gates).toHaveLength(2);

  // While the second (login:true) call is running, a default discover() coalesces onto it.
  const pCoalesced = port.discover();
  await Promise.resolve();
  expect(gates).toHaveLength(2);
  expect(inFlight).toBe(1);

  gates[1]!.resolve(makeView("claude", HANDLE));
  await flushGates(3);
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

test("a disposed session HANDLE_CLOSED refusal maps to provider failure without leaking host details", async () => {
  const closedSession = fakeSession();
  closedSession.session.turn = async () => {
    throw {
      code: "HANDLE_CLOSED",
      message: "/Users/example/.secret/token pid 98765",
      promptDispatched: false,
    };
  };
  const { session } = await opened({ openSession: async () => closedSession.session });
  expectRefusal(await session.turn("after dispose", () => {}), "PROVIDER_FAILED");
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

interface CompactionFake {
  readonly port: ExternalBrainPort;
  readonly prompts: string[];
  readonly openRequests: ExternalBrainOpenRequest[];
  readonly opened: () => number;
  readonly closed: () => number;
  readonly cancelled: () => number;
}

function compactionFake(options: CompactionFakeOptions = {}): CompactionFake {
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

async function compactWith(
  fake: CompactionFake,
  request: HandoffCompactionRequest,
  options: { readonly timeoutMs?: number } = {},
) {
  const compact = createDefaultHandoffCompactor({ brain: fake.port, target: TARGET, ...options });
  return await compact(request);
}

function compactionRequest(overrides: Partial<HandoffCompactionRequest> = {}): HandoffCompactionRequest {
  return {
    sessionKey: "factory-1",
    previousHeader: null,
    transcript: "TRANSCRIPT",
    maxBytes: 512,
    reasoningBudget: "low",
    ...overrides,
  };
}

test("createDefaultHandoffCompactor runs a low-effort background session, truncates to maxBytes, and closes", async () => {
  const fake = compactionFake({
    reply: () => [
      { kind: "thought", text: "internal reasoning" },
      { kind: "text", text: "  HEADER " },
      { kind: "text", text: `${"BODY🚀".repeat(20)}  ` },
    ],
  });
  const result = await compactWith(
    fake,
    compactionRequest({ previousHeader: "PREVIOUS-HEADER", transcript: "TRANSCRIPT-MARKER", maxBytes: 32 }),
  );

  expect(result).toBe(truncateUtf8Bytes(`HEADER ${"BODY🚀".repeat(20)}`, 32));
  expect(result).not.toContain("internal reasoning");
  expect(fake.openRequests).toEqual([{ target: TARGET, reasoningBudget: "low" }]);
  expect(fake.prompts).toHaveLength(1);
  const prompt = fake.prompts[0] ?? "";
  for (const text of [
    "PREVIOUS-HEADER",
    "TRANSCRIPT-MARKER",
    "low-effort",
    "32 UTF-8 bytes",
    "constraints, decisions, file paths, TODOs, failures, and open questions",
  ]) {
    expect(prompt).toContain(text);
  }
  expect(fake.opened()).toBe(1);
  expect(fake.closed()).toBe(1);
  expect(fake.cancelled()).toBe(0);
});

test("createDefaultHandoffCompactor falls back deterministically on empty reply and open failure", async () => {
  const empty = compactionFake({ reply: () => [{ kind: "text", text: "   " }] });
  expect(
    await compactWith(empty, compactionRequest({ previousHeader: "PREVIOUS", maxBytes: 10 })),
  ).toBe("PREV\nTRANS");
  expect(empty.closed()).toBe(1);

  const refused = compactionFake({
    openFailure: { ok: false, code: "PROVIDER_FAILED", message: "provider unavailable" },
  });
  expect(
    await compactWith(refused, compactionRequest({ transcript: "TRANSCRIPT-ONLY", maxBytes: 8 })),
  ).toBe(truncateUtf8Bytes("TRANSCRIPT-ONLY", 8));
  expect(refused.openRequests).toEqual([{ target: TARGET, reasoningBudget: "low" }]);
  expect(refused.opened()).toBe(0);
  expect(refused.closed()).toBe(0);
});

test("createDefaultHandoffCompactor cancels, falls back, and closes on timeout", async () => {
  const fake = compactionFake({ pending: true });
  const result = await compactWith(
    fake,
    compactionRequest({ previousHeader: "PREVIOUS", maxBytes: 12 }),
    { timeoutMs: 10 },
  );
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

async function runCrossSegmentRounds(
  db: LeaseDb,
  fake: CompactionFake,
  sessionKey: string,
  onRound?: (round: number, record: HandoffHeaderRecord) => void,
) {
  const compactor = createHandoffCompactor({
    db,
    compact: createDefaultHandoffCompactor({ brain: fake.port, target: TARGET }),
    now: () => 1_000,
  });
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
    if (record === null) return null;
    onRound?.(round, record);
  }
  return loadHandoffHeader(db, sessionKey);
}

test("createDefaultHandoffCompactor preserves all constraints across 15 cross-segment rounds", async () => {
  const db = handoffDb();
  try {
    const fake = crossSegmentFake();
    let recall = 0;
    let previousHeaderInjected = 0;
    const final = await runCrossSegmentRounds(db, fake, "factory-recall", (round, record) => {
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
    });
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
    const final = await runCrossSegmentRounds(db, lossy, "factory-recall-lossy");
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
  expect((await port.discover()).ok).toBe(true);
  const result = await createDefaultHandoffCompactor({ brain: port, target: TARGET })(
    compactionRequest({ transcript: "Round 1 transcript." }),
  );
  expect(result).toBe("COMPACTED-HEADER");
  expect(fake.calls.listModels).toHaveLength(0);
  expect(fake.calls.openSession).toHaveLength(1);
  expect(fake.calls.openSession[0]?.contract).toEqual({
    profile: "agentic",
    reasoningEffort: "low",
    timeoutMs: 30_000,
  });
});

test("openSession keeps explicit model with reasoningBudget in model.reasoningEffort", async () => {
  const fake = fakeHub();
  const port = createAgentsHubBrainPort(fake.hub);
  expect((await port.discover()).ok).toBe(true);
  const opened = await port.openSession({
    target: TARGET,
    model: { modelId: "claude-x", provider: "anthropic" },
    reasoningBudget: "low",
  });
  expect(opened.ok).toBe(true);
  expect(fake.calls.listModels).toHaveLength(0);
  expect(fake.calls.openSession[0]?.contract).toEqual({
    profile: "agentic",
    model: { modelId: "claude-x", provider: "anthropic", reasoningEffort: "low" },
  });
  expect("reasoningEffort" in (fake.calls.openSession[0]?.contract ?? {})).toBe(false);
});

test("setModel forwards model selection, maps errors via probe refusal, and reports UNSUPPORTED when absent", async () => {
  const created = fakeSession();
  const { session } = await opened({ openSession: async () => created.session });
  expect(typeof session.setModel).toBe("function");

  expect(
    await session.setModel!({
      provider: "anthropic",
      modelId: "claude-next",
      reasoningEffort: "high",
    }),
  ).toEqual({ ok: true, value: undefined });
  expect(await session.setModel!({ modelId: "claude-bare", provider: "", reasoningEffort: null })).toEqual({
    ok: true,
    value: undefined,
  });
  expect(created.setModelCalls).toEqual([
    { modelId: "claude-next", provider: "anthropic", reasoningEffort: "high" },
    { modelId: "claude-bare" },
  ]);

  const failingModel = fakeSession({
    setModelError: { code: "MODEL_NOT_FOUND", message: "/private/path pid 9999" },
  });
  const failingOpen = await opened({ openSession: async () => failingModel.session });
  expectRefusal(await failingOpen.session.setModel!({ modelId: "ghost" }), "MODEL_NOT_FOUND");

  const failingGeneric = fakeSession({ setModelError: new Error("/private/path pid 9999") });
  const genericOpen = await opened({ openSession: async () => failingGeneric.session });
  expectRefusal(await genericOpen.session.setModel!({ modelId: "ghost" }), "PROBE_FAILED");

  const unsupported = fakeSession({ omitSetModel: true });
  const unsupportedOpen = await opened({ openSession: async () => unsupported.session });
  expect(await unsupportedOpen.session.setModel!({ modelId: "claude-x" })).toEqual({
    ok: false,
    code: "UNSUPPORTED",
    message: "The external harness operation is unsupported.",
  });
});

test("discoverSummary and runOnce use the native 0.6.2 hub APIs when available", async () => {
  const seenCalls: { contract?: ContractView; request?: TurnRequestView } = {};
  const fake = fakeHub();
  fake.hub.discoverSummary = async () => [
    {
      entry: ENTRY,
      status: "verified",
      runtime: { handle: HANDLE, entry: ENTRY },
      adaptation: adaptation(ENTRY, ["agentic"], "catalog"),
      profileBindings: [],
      hostAuth: "ready",
      catalogTier: "catalog",
    },
    {
      entry: OTHER_ENTRY,
      status: "untrusted",
      trustFailureReason: "world_writable",
      adaptation: adaptation(OTHER_ENTRY, ["agentic"], "unavailable"),
      profileBindings: [],
      hostAuth: "unobserved",
      catalogTier: "unavailable",
    },
  ];
  fake.hub.runOnce = async (_runtime, contract, request, onFrame) => {
    seenCalls.contract = contract;
    seenCalls.request = request;
    onFrame?.({ kind: "text", seq: 1, delta: "COMPACTED" });
    onFrame?.({ kind: "usage", seq: 2, usage: { inputTokens: 8, outputTokens: 3 } });
    return { outcome: { stop: { reason: "end_turn" } }, proof: proof() };
  };

  const port = createAgentsHubBrainPort(fake.hub, { mkdir: async () => {} });
  expect(await port.discover()).toEqual({
    ok: true,
    value: [{ id: ENTRY, executable: ENTRY, catalogTier: "catalog" }],
  });
  expect(fake.calls.discover()).toBe(0);

  const frames: ExternalBrainFrame[] = [];
  const res = await port.runOnce!(
    { target: TARGET, prompt: "hi", reasoningBudget: "low", timeoutMs: 5_000 },
    (frame) => frames.push(frame),
  );
  expect(res).toEqual({ ok: true, value: undefined });
  expect(seenCalls.contract).toEqual({ profile: "agentic", reasoningEffort: "low", timeoutMs: 5_000 });
  expect(seenCalls.request?.prompt).toBe("hi");
  expect(frames).toEqual([
    { kind: "text", text: "COMPACTED" },
    {
      kind: "status",
      status: "end_turn",
      usage: {
        inputTokens: 8,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        outputTokens: 3,
        reasoningTokens: null,
        costUsd: null,
        contextWindowUsed: null,
        contextWindowSize: null,
      },
    },
  ]);

  const compacted = await createDefaultHandoffCompactor({ brain: port, target: TARGET, timeoutMs: 1_500 })(
    compactionRequest({ transcript: "Round 1." }),
  );
  expect(compacted).toBe("COMPACTED");
  expect(fake.calls.openSession).toHaveLength(0);
  expect(seenCalls.contract).toEqual({ profile: "agentic", reasoningEffort: "low", timeoutMs: 1_500 });
});

test("createDefaultHandoffCompactor returns fallback on timeout when runOnce ignores AbortSignal", async () => {
  const deferred: { release?: (result: ExternalBrainResult<void>) => void } = {};
  let observedSignal: AbortSignal | undefined;
  let runOnceCalls = 0;
  const port: ExternalBrainPort = {
    discover: async () => ({ ok: true, value: [TARGET] }),
    probe: async () => ({ ok: true, value: undefined }),
    openSession: async () => ({ ok: false, code: "UNSUPPORTED", message: "unused" }),
    runOnce: async (_request, _onFrame, signal) => {
      runOnceCalls += 1;
      observedSignal = signal;
      // Intentionally ignore AbortSignal until released after assertion.
      return await new Promise<ExternalBrainResult<void>>((resolve) => {
        deferred.release = resolve;
      });
    },
  };

  try {
    const compact = createDefaultHandoffCompactor({ brain: port, target: TARGET, timeoutMs: 30 });
    const result = await compact(compactionRequest({ previousHeader: "PREVIOUS", maxBytes: 12 }));
    expect(result).toBe("PREVI\nTRANSC");
    expect(runOnceCalls).toBe(1);
    expect(observedSignal?.aborted).toBe(true);
  } finally {
    deferred.release?.({ ok: false, code: "CANCELLED", message: "released" });
  }
});

test("createDefaultHandoffCompactor returns fallback on timeout and closes a late-opened session", async () => {
  const openDeferred: { release?: (result: ExternalBrainResult<ExternalBrainSession>) => void } = {};
  const closeDeferred: { resolve?: () => void } = {};
  const closedPromise = new Promise<void>((resolve) => {
    closeDeferred.resolve = resolve;
  });
  let closeCalls = 0;
  let turnCalls = 0;
  const lateSession: ExternalBrainSession = {
    pgid: null,
    async turn() {
      turnCalls += 1;
      return { ok: true, value: undefined };
    },
    cancel() {},
    async close() {
      closeCalls += 1;
      closeDeferred.resolve?.();
      return { pgid: null, treeState: "gone" };
    },
  };
  const port: ExternalBrainPort = {
    discover: async () => ({ ok: true, value: [TARGET] }),
    probe: async () => ({ ok: true, value: undefined }),
    openSession: async () =>
      await new Promise<ExternalBrainResult<ExternalBrainSession>>((resolve) => {
        openDeferred.release = resolve;
      }),
  };

  const compact = createDefaultHandoffCompactor({ brain: port, target: TARGET, timeoutMs: 30 });
  const result = await compact(compactionRequest({ previousHeader: "PREVIOUS", maxBytes: 12 }));
  expect(result).toBe("PREVI\nTRANSC");
  expect(closeCalls).toBe(0);
  expect(turnCalls).toBe(0);

  openDeferred.release?.({ ok: true, value: lateSession });
  await closedPromise;
  expect(closeCalls).toBe(1);
  expect(turnCalls).toBe(0);
});
