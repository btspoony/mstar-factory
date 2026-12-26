import { expect, test } from "nsh/test";
import type { AgentsHub } from "agents-hub";
import {
  AGENTS_HUB_ENGINE_DESCRIPTOR,
  createAgentsHubClient,
  createAgentsHubEngine,
  type AgentsHubDiscoveryView,
  type AgentsHubEngineClient,
  type AgentsHubRuntimeView,
} from "./agents-hub-engine";
import { createEngineFlow, type FactoryJourney, type FactoryJourneyViewModel } from "./engine-flow";

const CLAUDE: AgentsHubRuntimeView = { handle: `rt_${"a".repeat(32)}`, entry: "claude" };
const CODEX: AgentsHubRuntimeView = { handle: `rt_${"b".repeat(32)}`, entry: "codex" };
const PI: AgentsHubRuntimeView = { handle: `rt_${"c".repeat(32)}`, entry: "pi" };

function adaptation(
  entry: string,
  supportedProfiles: readonly string[] = ["agentic"],
  catalogTier?: "catalog" | "default_only" | "session_advertised" | "unavailable",
) {
  return { entry, supportedProfiles, ...(catalogTier === undefined ? {} : { catalogTier }) };
}

function discovery(overrides: Partial<AgentsHubDiscoveryView> = {}): AgentsHubDiscoveryView {
  return {
    runtimes: [],
    notInstalled: [],
    untrusted: [],
    probeFailed: [],
    adaptations: [],
    ...overrides,
  };
}

interface FakeClientOptions {
  readonly discover: () => Promise<AgentsHubDiscoveryView>;
  readonly probeFor?: (runtime: AgentsHubRuntimeView, profile: "agentic") => Promise<unknown>;
}

function fakeClient(options: FakeClientOptions) {
  const probes: { runtime: AgentsHubRuntimeView; profile: "agentic" }[] = [];
  let activeProbes = 0;
  let maxConcurrentProbes = 0;
  let discovers = 0;
  let closes = 0;
  const client: AgentsHubEngineClient = {
    async discover() {
      discovers += 1;
      return await options.discover();
    },
    async probeFor(runtime, profile) {
      probes.push({ runtime, profile });
      activeProbes += 1;
      maxConcurrentProbes = Math.max(maxConcurrentProbes, activeProbes);
      try {
        if (options.probeFor) return await options.probeFor(runtime, profile);
        return { profile };
      } finally {
        activeProbes -= 1;
      }
    },
    async close() {
      closes += 1;
    },
  };
  return {
    client,
    calls: {
      discovers: () => discovers,
      probes,
      closes: () => closes,
      maxConcurrentProbes: () => maxConcurrentProbes,
    },
  };
}

async function settle(turns = 60): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
}

function holdGate() {
  let release: (() => void) | null = null;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  let opened = false;
  return {
    promise,
    open() {
      if (opened) return;
      opened = true;
      release?.();
    },
  };
}

function choose(journey: FactoryJourney, id: string) {
  const choice = journey.state().choices.find((item) => item.id === id);
  expect(choice).not.toBeUndefined();
  choice!.select();
}

function userFacingCopy(view: FactoryJourneyViewModel): string {
  return [
    view.title,
    ...view.choices.flatMap((choice) => [choice.label, choice.status]),
    ...view.curated.flatMap((item) => [item.label, item.guidance]),
    ...view.catalog.flatMap((item) => [item.label, item.transportLabel, item.guidance]),
    view.guide?.title ?? "",
    ...(view.guide?.steps ?? []).flatMap((step) => [step.detail, step.command ?? ""]),
    view.guide?.action?.label ?? "",
    view.primaryAction?.label ?? "",
    view.secondaryAction?.label ?? "",
  ].join("\n");
}

test("the engine descriptor never exposes an internal library name", () => {
  expect(AGENTS_HUB_ENGINE_DESCRIPTOR).toEqual({
    id: "agents-hub",
    label: "驱动引擎",
    optionLabel: "驱动引擎",
  });
  const engine = createAgentsHubEngine({ client: fakeClient({ discover: async () => discovery() }).client });
  expect(engine.descriptor).toEqual(AGENTS_HUB_ENGINE_DESCRIPTOR);
});

test("start lists every discovered engine with official names and auto-probes only the first", async () => {
  const fake = fakeClient({
    discover: async () =>
      discovery({
        runtimes: [CLAUDE, CODEX, PI],
        adaptations: [adaptation("claude"), adaptation("codex"), adaptation("pi", ["pure_reasoning"])],
      }),
  });
  const journey = createAgentsHubEngine({ client: fake.client }).create();
  let notifications = 0;
  journey.subscribe(() => {
    notifications += 1;
  });

  expect(journey.state().title).toBe("准备选择驱动引擎");
  journey.start();
  journey.start();
  expect(journey.state()).toMatchObject({ title: "正在扫描本机驱动引擎", busy: true });
  expect(journey.state().primaryAction).toMatchObject({ label: "进入工厂", enabled: false });
  expect(journey.state().secondaryAction?.label).toBe("停止检查");

  await settle();
  expect(notifications).toBeGreaterThanOrEqual(2);
  expect(fake.calls.discovers()).toBe(1);
  expect(fake.calls.probes).toEqual([{ runtime: CLAUDE, profile: "agentic" }]);
  expect(fake.calls.closes()).toBe(1);
  expect(fake.calls.maxConcurrentProbes()).toBe(1);

  const ready = journey.state();
  expect(ready).toMatchObject({
    title: "驱动引擎已就绪",
    stage: 2,
    busy: false,
    litFactory: true,
    finished: false,
    selectedEngine: "Claude Code",
    empty: false,
  });
  expect(ready.choices.map((choice) => [choice.label, choice.state, choice.status, choice.selected])).toEqual([
    ["Claude Code", "ready", "已就绪", true],
    ["Codex", "pending", "待检测", false],
  ]);
  expect(ready.primaryAction).toMatchObject({ label: "进入工厂", enabled: true });
  expect(ready.secondaryAction?.label).toBe("重新扫描");
  expect(ready.guide).toBeNull();

  ready.primaryAction?.run();
  const finished = journey.state();
  expect(finished.title).toBe("已完成设置");
  expect(finished.finished).toBe(true);
  expect(finished.selectedEngine).toBe("Claude Code");
  expect(finished.primaryAction).toBeNull();
  expect(finished.secondaryAction).toBeNull();
});

test("auto-start through the engine flow creates and starts the selected journey", async () => {
  const fake = fakeClient({ discover: async () => discovery() });
  const flow = createEngineFlow({ engines: [createAgentsHubEngine({ client: fake.client })] });
  expect(flow.state().engine).toEqual(AGENTS_HUB_ENGINE_DESCRIPTOR);
  expect(flow.state().engines).toEqual([AGENTS_HUB_ENGINE_DESCRIPTOR]);
  expect(flow.state().busy).toBe(false);
  flow.start();
  expect(flow.state().busy).toBe(true);
  await settle();
  expect(flow.state().title).toBe("未找到可用的驱动引擎");
  flow.dispose();
});

test("selecting another discovered engine probes it on demand without concurrent probes", async () => {
  const claudeGate = holdGate();
  const fake = fakeClient({
    discover: async () =>
      discovery({
        runtimes: [CLAUDE, CODEX],
        adaptations: [adaptation("claude"), adaptation("codex")],
      }),
    probeFor: async (runtime) => {
      if (runtime.entry === "claude") await claudeGate.promise;
      return {};
    },
  });
  const journey = createAgentsHubEngine({ client: fake.client }).create();
  journey.start();
  await settle();

  expect(fake.calls.probes.map((call) => call.runtime.entry)).toEqual(["claude"]);
  expect(journey.state().choices.map((choice) => [choice.id, choice.state, choice.selected])).toEqual([
    ["claude", "checking", true],
    ["codex", "pending", false],
  ]);

  // Selecting the pending engine changes selection but must not start a second probe.
  choose(journey, "codex");
  expect(journey.state().choices.map((choice) => [choice.id, choice.state, choice.selected])).toEqual([
    ["claude", "checking", false],
    ["codex", "pending", true],
  ]);
  await settle();
  expect(fake.calls.probes.map((call) => call.runtime.entry)).toEqual(["claude"]);
  expect(fake.calls.maxConcurrentProbes()).toBe(1);

  claudeGate.open();
  await settle();
  expect(fake.calls.probes.map((call) => call.runtime.entry)).toEqual(["claude", "codex"]);
  expect(fake.calls.maxConcurrentProbes()).toBe(1);
  expect(journey.state()).toMatchObject({ title: "驱动引擎已就绪", selectedEngine: "Codex" });
  expect(journey.state().choices.map((choice) => [choice.id, choice.state])).toEqual([
    ["claude", "ready"],
    ["codex", "ready"],
  ]);
});

test("switching to a ready engine keeps its state without re-probing", async () => {
  const fake = fakeClient({
    discover: async () =>
      discovery({
        runtimes: [CLAUDE, CODEX],
        adaptations: [adaptation("claude"), adaptation("codex")],
      }),
  });
  const journey = createAgentsHubEngine({ client: fake.client }).create();
  journey.start();
  await settle();
  choose(journey, "codex");
  await settle();
  expect(journey.state().selectedEngine).toBe("Codex");
  expect(fake.calls.probes.map((call) => call.runtime.entry)).toEqual(["claude", "codex"]);
  choose(journey, "claude");
  expect(journey.state().selectedEngine).toBe("Claude Code");
  expect(fake.calls.probes.map((call) => call.runtime.entry)).toEqual(["claude", "codex"]);
});

test("auth recovery names the exact engine while other discovered engines stay clickable", async () => {
  const fake = fakeClient({
    discover: async () =>
      discovery({
        runtimes: [CLAUDE, CODEX],
        adaptations: [adaptation("claude"), adaptation("codex")],
      }),
    probeFor: async (runtime) => {
      if (runtime.entry === "claude") throw { code: "HOST_AUTH_UNAVAILABLE", message: "fixture auth" };
      return {};
    },
  });
  const journey = createAgentsHubEngine({ client: fake.client }).create();
  journey.start();
  await settle();

  const blocked = journey.state();
  expect(blocked.title).toBe("选择驱动引擎");
  expect(blocked.selectedEngine).toBe("Claude Code");
  expect(blocked.primaryAction).toMatchObject({ label: "进入工厂", enabled: false });
  expect(blocked.choices.map((choice) => [choice.label, choice.state, choice.status])).toEqual([
    ["Claude Code", "auth_unavailable", "需登录"],
    ["Codex", "pending", "待检测"],
  ]);
  expect(blocked.guide?.title).toContain("Claude Code");
  expect(blocked.guide?.title).toContain("登录");
  expect(blocked.guide?.steps.map((step) => step.detail).join("\n")).toContain("Claude Code");
  expect(blocked.guide?.action?.label).toBe("重新检查 Claude Code");

  choose(journey, "codex");
  await settle();
  expect(journey.state()).toMatchObject({ title: "驱动引擎已就绪", selectedEngine: "Codex" });
  expect(journey.state().primaryAction).toMatchObject({ label: "进入工厂", enabled: true });
  expect(journey.state().guide).toBeNull();
  expect(fake.calls.probes.map((call) => call.runtime.entry)).toEqual(["claude", "codex"]);
});

test("probe-failed and untrusted recovery name the engine and keep other engines clickable", async () => {
  const failed = fakeClient({
    discover: async () =>
      discovery({
        runtimes: [CLAUDE, CODEX],
        adaptations: [adaptation("claude"), adaptation("codex")],
      }),
    probeFor: async (runtime) => {
      if (runtime.entry === "claude") throw { code: "PROBE_FAILED", message: "fixture probe" };
      return {};
    },
  });
  const failedJourney = createAgentsHubEngine({ client: failed.client }).create();
  failedJourney.start();
  await settle();
  expect(failedJourney.state().choices[0]).toMatchObject({
    label: "Claude Code",
    state: "probe_failed",
    status: "探测失败",
  });
  expect(failedJourney.state().guide?.title).toContain("Claude Code");
  expect(failedJourney.state().guide?.title).toContain("探测失败");
  choose(failedJourney, "codex");
  await settle();
  expect(failedJourney.state().selectedEngine).toBe("Codex");
  expect(failedJourney.state().title).toBe("驱动引擎已就绪");

  const untrusted = fakeClient({
    discover: async () =>
      discovery({ untrusted: ["kimi"], probeFailed: ["dsh"] }),
  });
  const untrustedJourney = createAgentsHubEngine({ client: untrusted.client }).create();
  untrustedJourney.start();
  await settle();
  const blocked = untrustedJourney.state();
  expect(blocked.title).toBe("选择驱动引擎");
  expect(blocked.choices.map((choice) => [choice.label, choice.state, choice.selected])).toEqual([
    ["Kimi Code", "untrusted", true],
    ["DeepSeek Harness", "probe_failed", false],
  ]);
  expect(blocked.primaryAction).toMatchObject({ enabled: false });
  expect(blocked.guide?.title).toContain("Kimi Code");
  expect(blocked.guide?.title).toContain("信任");
  expect(blocked.guide?.steps.map((step) => step.detail).join("\n")).toContain("Kimi Code");

  choose(untrustedJourney, "dsh");
  expect(untrustedJourney.state().selectedEngine).toBe("DeepSeek Harness");
  expect(untrustedJourney.state().guide?.title).toContain("DeepSeek Harness");
  expect(untrustedJourney.state().guide?.title).toContain("探测失败");
  choose(untrustedJourney, "kimi");
  expect(untrustedJourney.state().selectedEngine).toBe("Kimi Code");
  expect(untrustedJourney.state().guide?.title).toContain("Kimi Code");
});

test("an UNTRUSTED_FILE refusal maps to untrusted recovery naming the engine", async () => {
  const fake = fakeClient({
    discover: async () =>
      discovery({
        runtimes: [CLAUDE, CODEX],
        adaptations: [adaptation("claude"), adaptation("codex")],
      }),
    probeFor: async (runtime) => {
      if (runtime.entry === "claude") throw { code: "UNTRUSTED_FILE", message: "fixture untrusted" };
      return {};
    },
  });
  const journey = createAgentsHubEngine({ client: fake.client }).create();
  journey.start();
  await settle();
  expect(journey.state().choices[0]).toMatchObject({
    label: "Claude Code",
    state: "untrusted",
    status: "未通过信任",
  });
  expect(journey.state().guide?.title).toContain("Claude Code");
  expect(journey.state().guide?.title).toContain("信任");
  expect(journey.state().choices[1]).toMatchObject({ label: "Codex", state: "pending", selected: false });
});

test("0-installed shows the curated six, the full 26 list and gates entering the factory", async () => {
  const fake = fakeClient({ discover: async () => discovery({ notInstalled: ["claude", "codex"] }) });
  const journey = createAgentsHubEngine({ client: fake.client }).create();
  journey.start();
  await settle();

  const empty = journey.state();
  expect(empty).toMatchObject({
    title: "未找到可用的驱动引擎",
    empty: true,
    choices: [],
    selectedEngine: null,
    needsAttention: true,
  });
  expect(empty.curated.map((item) => item.label)).toEqual([
    "Claude Code",
    "Codex",
    "DeepSeek Harness",
    "OpenCode",
    "Kimi Code",
    "Cursor Agent",
  ]);
  expect(empty.catalog).toHaveLength(26);
  expect(empty.catalog.find((item) => item.id === "claude")?.transportLabel).toBe("原生 SDK");
  expect(empty.catalog.find((item) => item.id === "codex")?.transportLabel).toBe("原生 SDK");
  expect(empty.catalog.find((item) => item.id === "pi")?.transportLabel).toBe("RPC");
  expect(empty.catalog.find((item) => item.id === "dsh")?.transportLabel).toBe("原生 SDK / ACP");
  expect(empty.primaryAction).toMatchObject({ label: "进入工厂", enabled: false });
  expect(empty.secondaryAction?.label).toBe("重新扫描");
  expect(empty.guide?.title).toBe("未找到可用的驱动引擎");
  const guidance = empty.guide?.steps.map((step) => step.detail).join("\n") ?? "";
  expect(guidance).toContain("重新扫描");
  expect(guidance).not.toContain("ACP");
  expect(empty.guide?.steps.every((step) => step.command === undefined)).toBe(true);
  const emptyCopy = userFacingCopy(empty);
  expect(emptyCopy).not.toContain("Agents Hub");
  expect(emptyCopy).not.toContain("大脑");
  expect(emptyCopy).not.toContain("Foreman 脑");
  expect(emptyCopy).not.toContain("DSH");
  expect(emptyCopy).not.toContain("Node.js");

  empty.primaryAction?.run();
  expect(journey.state().finished).toBe(false);
  expect(journey.state().empty).toBe(true);

  empty.secondaryAction?.run();
  expect(journey.state().busy).toBe(true);
  await settle();
  expect(fake.calls.discovers()).toBe(2);
  expect(fake.calls.closes()).toBe(2);
});

test("a lifecycle return rechecks blocking answers with the same selection but never ready or entered", async () => {
  const empty = fakeClient({ discover: async () => discovery() });
  const emptyJourney = createAgentsHubEngine({ client: empty.client }).create();
  emptyJourney.start();
  await settle();
  expect(emptyJourney.state().title).toBe("未找到可用的驱动引擎");
  emptyJourney.setFocused(false);
  expect(empty.calls.discovers()).toBe(1);
  emptyJourney.setFocused(true);
  expect(emptyJourney.state().busy).toBe(true);
  expect(empty.calls.discovers()).toBe(2);
  emptyJourney.setFocused(true);
  expect(empty.calls.discovers()).toBe(2);
  await settle();
  expect(empty.calls.discovers()).toBe(2);
  expect(emptyJourney.state().title).toBe("未找到可用的驱动引擎");

  const ready = fakeClient({
    discover: async () =>
      discovery({ runtimes: [CLAUDE], adaptations: [adaptation("claude")] }),
  });
  const readyJourney = createAgentsHubEngine({ client: ready.client }).create();
  readyJourney.start();
  await settle();
  expect(readyJourney.state().title).toBe("驱动引擎已就绪");
  readyJourney.setFocused(true);
  expect(readyJourney.state().busy).toBe(false);
  expect(ready.calls.discovers()).toBe(1);
  await settle();
  readyJourney.state().primaryAction?.run();
  expect(readyJourney.state().finished).toBe(true);
  readyJourney.setFocused(true);
  await settle();
  expect(ready.calls.discovers()).toBe(1);
});

test("a blocking lifecycle return rechecks the selected second engine and keeps it selected", async () => {
  const fake = fakeClient({
    discover: async () =>
      discovery({
        runtimes: [CLAUDE, CODEX],
        adaptations: [adaptation("claude"), adaptation("codex")],
      }),
    probeFor: async (runtime) => {
      if (runtime.entry === "codex") throw { code: "PROBE_FAILED", message: "fixture codex" };
      return {};
    },
  });
  const journey = createAgentsHubEngine({ client: fake.client }).create();
  journey.start();
  await settle();
  expect(journey.state().title).toBe("驱动引擎已就绪");
  choose(journey, "codex");
  await settle();
  expect(journey.state().title).toBe("选择驱动引擎");
  expect(journey.state().guide?.title).toContain("Codex");

  journey.setFocused(false);
  journey.setFocused(true);
  expect(journey.state().busy).toBe(true);
  await settle();
  expect(fake.calls.probes.map((call) => call.runtime.entry)).toEqual(["claude", "codex", "codex"]);
  expect(journey.state().selectedEngine).toBe("Codex");
  expect(journey.state().guide?.title).toContain("Codex");
  expect(journey.state().guide?.title).not.toContain("Claude Code");
});

test("a discovery failure renders honest top-level recovery without inventing an engine", async () => {
  const auth = fakeClient({
    discover: async () => {
      throw { code: "HOST_AUTH_UNAVAILABLE", message: "fixture auth" };
    },
  });
  const authJourney = createAgentsHubEngine({ client: auth.client }).create();
  authJourney.start();
  await settle();
  expect(authJourney.state().title).toBe("宿主认证不可用");
  expect(authJourney.state().needsAttention).toBe(true);
  expect(authJourney.state().choices).toEqual([]);
  expect(authJourney.state().primaryAction).toMatchObject({ label: "进入工厂", enabled: false });
  expect(authJourney.state().guide?.title).toBe("宿主认证不可用");

  const broken = fakeClient({
    discover: async () => {
      throw { code: "INTERNAL", message: "fixture discovery failure" };
    },
  });
  const brokenJourney = createAgentsHubEngine({ client: broken.client }).create();
  brokenJourney.start();
  await settle();
  expect(brokenJourney.state().title).toBe("驱动引擎探测失败");
  expect(brokenJourney.state().guide?.title).toBe("驱动引擎探测失败");
});

test("stop, reset and dispose invalidate pending discovery and probe results", async () => {
  const stopGate = holdGate();
  const stopping = fakeClient({
    discover: async () => {
      await stopGate.promise;
      return discovery({ runtimes: [CLAUDE], adaptations: [adaptation("claude")] });
    },
  });
  const stoppedJourney = createAgentsHubEngine({ client: stopping.client }).create();
  stoppedJourney.start();
  expect(stoppedJourney.state().busy).toBe(true);
  stoppedJourney.state().secondaryAction?.run();
  expect(stoppedJourney.state().title).toBe("检查已停止");
  expect(stoppedJourney.state().choices).toEqual([]);
  expect(stoppedJourney.state().primaryAction).toMatchObject({ enabled: false });
  expect(stoppedJourney.state().secondaryAction?.label).toBe("重新扫描");
  stopGate.open();
  await settle();
  expect(stoppedJourney.state().title).toBe("检查已停止");
  expect(stopping.calls.closes()).toBe(1);

  const resetting = fakeClient({ discover: async () => discovery() });
  const resetJourney = createAgentsHubEngine({ client: resetting.client }).create();
  resetJourney.start();
  await settle();
  expect(resetJourney.state().title).toBe("未找到可用的驱动引擎");
  resetJourney.reset();
  expect(resetJourney.state()).toMatchObject({
    title: "检查已停止",
    busy: false,
    finished: false,
    choices: [],
  });
  expect(resetJourney.state().primaryAction).toMatchObject({ enabled: false });
  expect(resetJourney.state().secondaryAction?.label).toBe("重新扫描");
  await settle();
  expect(resetJourney.state().title).toBe("检查已停止");
  expect(resetting.calls.discovers()).toBe(1);
  resetJourney.start();
  expect(resetJourney.state()).toMatchObject({ title: "正在扫描本机驱动引擎", busy: true, finished: false });
  await settle();
  expect(resetJourney.state().title).toBe("未找到可用的驱动引擎");
  expect(resetting.calls.discovers()).toBe(2);

  const disposeGate = holdGate();
  const disposing = fakeClient({
    discover: async () => {
      await disposeGate.promise;
      return discovery({ runtimes: [CLAUDE], adaptations: [adaptation("claude")] });
    },
  });
  const disposedJourney = createAgentsHubEngine({ client: disposing.client }).create();
  let lateNotifications = 0;
  disposedJourney.start();
  disposedJourney.subscribe(() => {
    lateNotifications += 1;
  });
  disposedJourney.dispose();
  expect(disposing.calls.closes()).toBe(1);
  disposeGate.open();
  await settle();
  expect(lateNotifications).toBe(0);
  expect(disposedJourney.state().title).toBe("正在扫描本机驱动引擎");
  expect(disposing.calls.closes()).toBe(1);

  const probeGate = holdGate();
  const probing = fakeClient({
    discover: async () =>
      discovery({ runtimes: [CLAUDE], adaptations: [adaptation("claude")] }),
    probeFor: async () => {
      await probeGate.promise;
      return {};
    },
  });
  const probingJourney = createAgentsHubEngine({ client: probing.client }).create();
  probingJourney.start();
  await settle();
  expect(probingJourney.state().choices[0]).toMatchObject({ id: "claude", state: "checking" });
  let probeNotifications = 0;
  probingJourney.subscribe(() => {
    probeNotifications += 1;
  });
  probingJourney.dispose();
  probeGate.open();
  await settle();
  expect(probeNotifications).toBe(0);
  expect(probingJourney.state().choices[0]).toMatchObject({ id: "claude", state: "checking" });
  expect(probing.calls.closes()).toBe(1);
});

test("user-facing copy uses driving-engine terminology with accurate protocol labels only in the 26 list", async () => {
  const fake = fakeClient({
    discover: async () =>
      discovery({
        runtimes: [CLAUDE, CODEX],
        adaptations: [adaptation("claude"), adaptation("codex")],
      }),
    probeFor: async (runtime) => {
      if (runtime.entry === "claude") throw { code: "HOST_AUTH_UNAVAILABLE", message: "fixture auth" };
      return {};
    },
  });
  const journey = createAgentsHubEngine({ client: fake.client }).create();
  journey.start();
  await settle();
  const copy = userFacingCopy(journey.state());
  expect(copy).not.toContain("Agents Hub");
  expect(copy).not.toContain("大脑");
  expect(copy).not.toContain("Foreman 脑");
  expect(copy).not.toContain("DSH");
  expect(copy).not.toContain("Node.js");
  for (const choice of journey.state().choices) {
    expect(choice.label).not.toContain("ACP");
    expect(choice.status).not.toContain("ACP");
    expect(choice.label).not.toContain("原生 SDK");
    expect(choice.status).not.toContain("RPC");
  }
  const claude = journey.state().catalog.find((item) => item.id === "claude");
  const codex = journey.state().catalog.find((item) => item.id === "codex");
  const pi = journey.state().catalog.find((item) => item.id === "pi");
  const dsh = journey.state().catalog.find((item) => item.id === "dsh");
  expect(claude?.transportLabel).toBe("原生 SDK");
  expect(codex?.transportLabel).toBe("原生 SDK");
  expect(pi?.transportLabel).toBe("RPC");
  expect(dsh?.transportLabel).toBe("原生 SDK / ACP");
  expect(journey.state().guide?.steps.every((step) => step.command === undefined)).toBe(true);
});

test("a stored engine that discovers and probes ready finishes directly with its entry id", async () => {
  const fake = fakeClient({
    discover: async () =>
      discovery({
        runtimes: [CLAUDE, CODEX],
        adaptations: [adaptation("claude"), adaptation("codex")],
      }),
  });
  const completed: string[] = [];
  const journey = createAgentsHubEngine({
    client: fake.client,
    restoreEntry: "codex",
    onSetupComplete: (entry) => completed.push(entry),
  }).create();
  journey.start();
  await settle();

  expect(fake.calls.discovers()).toBe(1);
  expect(fake.calls.probes).toEqual([{ runtime: CODEX, profile: "agentic" }]);
  expect(journey.state()).toMatchObject({
    title: "已完成设置",
    finished: true,
    scene: "finish",
    stage: 2,
    selectedEngine: "Codex",
    selectedEngineId: "codex",
  });
  expect(journey.state().primaryAction).toBeNull();
  expect(completed).toEqual([]);
});

test("a stored engine that is missing falls back to onboarding with the first discovered engine", async () => {
  const fake = fakeClient({
    discover: async () =>
      discovery({ runtimes: [CLAUDE], adaptations: [adaptation("claude")] }),
  });
  const journey = createAgentsHubEngine({ client: fake.client, restoreEntry: "codex" }).create();
  journey.start();
  await settle();

  expect(fake.calls.probes.map((call) => call.runtime.entry)).toEqual(["claude"]);
  expect(journey.state()).toMatchObject({
    title: "驱动引擎已就绪",
    finished: false,
    selectedEngine: "Claude Code",
    selectedEngineId: "claude",
  });
  expect(journey.state().primaryAction).toMatchObject({ label: "进入工厂", enabled: true });
});

test("a stored untrusted, probe-failed, auth-unavailable or failed-discovery engine stays in onboarding", async () => {
  const untrusted = fakeClient({
    discover: async () =>
      discovery({
        runtimes: [CLAUDE],
        adaptations: [adaptation("claude")],
        untrusted: ["kimi"],
      }),
  });
  const untrustedJourney = createAgentsHubEngine({ client: untrusted.client, restoreEntry: "kimi" }).create();
  untrustedJourney.start();
  await settle();
  expect(untrusted.calls.probes).toEqual([]);
  expect(untrustedJourney.state()).toMatchObject({
    title: "选择驱动引擎",
    finished: false,
    selectedEngine: "Kimi Code",
    selectedEngineId: "kimi",
  });
  expect(untrustedJourney.state().guide?.title).toContain("Kimi Code");
  expect(untrustedJourney.state().guide?.title).toContain("信任");

  const failed = fakeClient({
    discover: async () =>
      discovery({ runtimes: [CLAUDE], adaptations: [adaptation("claude")] }),
    probeFor: async () => {
      throw { code: "PROBE_FAILED", message: "fixture probe" };
    },
  });
  const failedJourney = createAgentsHubEngine({ client: failed.client, restoreEntry: "claude" }).create();
  failedJourney.start();
  await settle();
  expect(failedJourney.state()).toMatchObject({
    title: "选择驱动引擎",
    finished: false,
    selectedEngine: "Claude Code",
    selectedEngineId: "claude",
  });
  expect(failedJourney.state().choices[0]).toMatchObject({ state: "probe_failed" });

  const auth = fakeClient({
    discover: async () =>
      discovery({ runtimes: [CLAUDE], adaptations: [adaptation("claude")] }),
    probeFor: async () => {
      throw { code: "HOST_AUTH_UNAVAILABLE", message: "fixture auth" };
    },
  });
  const authJourney = createAgentsHubEngine({ client: auth.client, restoreEntry: "claude" }).create();
  authJourney.start();
  await settle();
  expect(authJourney.state()).toMatchObject({ title: "选择驱动引擎", finished: false, selectedEngineId: "claude" });
  expect(authJourney.state().choices[0]).toMatchObject({ state: "auth_unavailable" });

  const broken = fakeClient({
    discover: async () => {
      throw { code: "INTERNAL", message: "fixture discovery failure" };
    },
  });
  const brokenJourney = createAgentsHubEngine({ client: broken.client, restoreEntry: "claude" }).create();
  brokenJourney.start();
  await settle();
  expect(brokenJourney.state()).toMatchObject({ title: "驱动引擎探测失败", finished: false, selectedEngineId: null });
});

test("enterFactory reports the selected entry before finishing and reset re-enters onboarding without restore", async () => {
  const fake = fakeClient({
    discover: async () =>
      discovery({
        runtimes: [CLAUDE, CODEX],
        adaptations: [adaptation("claude"), adaptation("codex")],
      }),
  });
  const completed: { entry: string; finishedAtCallback: boolean }[] = [];
  const journey = createAgentsHubEngine({
    client: fake.client,
    onSetupComplete: (entry) => completed.push({ entry, finishedAtCallback: journey.state().finished }),
  }).create();
  journey.start();
  await settle();
  choose(journey, "codex");
  await settle();
  expect(journey.state().selectedEngineId).toBe("codex");
  journey.state().primaryAction?.run();
  expect(completed).toEqual([{ entry: "codex", finishedAtCallback: false }]);
  expect(journey.state()).toMatchObject({ finished: true, selectedEngineId: "codex", selectedEngine: "Codex" });

  const restoring = fakeClient({
    discover: async () =>
      discovery({
        runtimes: [CLAUDE, CODEX],
        adaptations: [adaptation("claude"), adaptation("codex")],
      }),
  });
  const restored = createAgentsHubEngine({ client: restoring.client, restoreEntry: "codex" }).create();
  restored.start();
  await settle();
  expect(restored.state()).toMatchObject({ finished: true, selectedEngineId: "codex" });

  restored.reset();
  expect(restored.state()).toMatchObject({
    title: "检查已停止",
    busy: false,
    finished: false,
    selectedEngineId: null,
    choices: [],
  });
  await settle();
  expect(restoring.calls.discovers()).toBe(1);
  restored.start();
  expect(restored.state()).toMatchObject({ title: "正在扫描本机驱动引擎", busy: true, finished: false });
  await settle();
  expect(restoring.calls.discovers()).toBe(2);
  expect(restoring.calls.probes.map((call) => call.runtime.entry)).toEqual(["codex", "claude"]);
  expect(restored.state()).toMatchObject({
    title: "驱动引擎已就绪",
    finished: false,
    selectedEngine: "Claude Code",
    selectedEngineId: "claude",
  });
});

test("selectedCatalogTier follows the selected engine's adaptation and defaults to unavailable", async () => {
  const fake = fakeClient({
    discover: async () =>
      discovery({
        runtimes: [CLAUDE, CODEX, PI],
        adaptations: [
          adaptation("claude", ["agentic"], "catalog"),
          adaptation("codex"),
          adaptation("pi", ["agentic"], "session_advertised"),
        ],
      }),
  });
  const journey = createAgentsHubEngine({ client: fake.client }).create();
  expect(journey.state().selectedCatalogTier).toBeNull();
  journey.start();
  await settle();
  expect(journey.state().selectedCatalogTier).toBe("catalog");
  choose(journey, "codex");
  await settle();
  expect(journey.state().selectedCatalogTier).toBe("unavailable");
  choose(journey, "pi");
  await settle();
  expect(journey.state().selectedCatalogTier).toBe("session_advertised");
});

test("the default client forwards adaptation catalogTier into selectedCatalogTier", async () => {
  const GEMINI: AgentsHubRuntimeView = { handle: `rt_${"d".repeat(32)}`, entry: "gemini" };
  const hubAdaptation = (
    entry: string,
    catalogTier?: "catalog" | "default_only" | "session_advertised" | "unavailable",
  ) => ({
    ...adaptation(entry, ["agentic"], catalogTier),
    status: "ready",
    reason: "none",
    profileBindings: [],
    catalogAvailable: catalogTier !== undefined && catalogTier !== "unavailable",
  });
  const openHub = async () =>
    ({
      discover: async () => ({
        runtimes: [CLAUDE, CODEX, PI, GEMINI],
        notInstalled: [],
        untrusted: [],
        probeFailed: [],
        adaptations: [
          hubAdaptation("claude", "catalog"),
          hubAdaptation("codex", "default_only"),
          hubAdaptation("pi", "session_advertised"),
          hubAdaptation("gemini"),
        ],
      }),
      probeFor: async (_runtime: unknown, profile: string) => ({ profile }),
      close: async () => {},
    }) as unknown as AgentsHub;

  const journey = createAgentsHubEngine({ client: createAgentsHubClient(openHub) }).create();
  journey.start();
  await settle();
  expect(journey.state().selectedCatalogTier).toBe("catalog");
  choose(journey, "codex");
  await settle();
  expect(journey.state().selectedCatalogTier).toBe("default_only");
  choose(journey, "pi");
  await settle();
  expect(journey.state().selectedCatalogTier).toBe("session_advertised");
  choose(journey, "gemini");
  await settle();
  expect(journey.state().selectedCatalogTier).toBe("unavailable");
});

test("closing the default client during open closes the hung-open hub once open settles", async () => {
  let releaseOpen!: (hub: AgentsHub) => void;
  const pendingOpen = new Promise<AgentsHub>((resolve) => {
    releaseOpen = resolve;
  });
  let closes = 0;
  const openedHub = {
    close: async () => {
      closes += 1;
    },
  } as unknown as AgentsHub;
  const client = createAgentsHubClient(() => pendingOpen);
  const discovering = client.discover().catch(() => null);
  const closing = client.close?.();
  releaseOpen(openedHub);
  await discovering;
  await closing;
  expect(closes).toBe(1);
});

test("HANDLE_CLOSED from a disposed hub or session maps cleanly to probe failure", async () => {
  const closedDiscover = fakeClient({
    discover: async () => {
      throw { code: "HANDLE_CLOSED", message: "/Users/example/.secret pid 4242", promptDispatched: false };
    },
  });
  const discoverJourney = createAgentsHubEngine({ client: closedDiscover.client }).create();
  discoverJourney.start();
  await settle();
  expect(discoverJourney.state().title).toBe("驱动引擎探测失败");
  expect(userFacingCopy(discoverJourney.state())).not.toContain("/Users/");
  expect(userFacingCopy(discoverJourney.state())).not.toContain("4242");

  const closedProbe = fakeClient({
    discover: async () =>
      discovery({ runtimes: [CLAUDE], adaptations: [adaptation("claude")] }),
    probeFor: async () => {
      throw { code: "HANDLE_CLOSED", message: "/Users/example/.secret pid 4242", promptDispatched: false };
    },
  });
  const probeJourney = createAgentsHubEngine({ client: closedProbe.client }).create();
  probeJourney.start();
  await settle();
  expect(probeJourney.state().choices[0]).toMatchObject({ state: "probe_failed", status: "探测失败" });
  expect(userFacingCopy(probeJourney.state())).not.toContain("/Users/");
  expect(userFacingCopy(probeJourney.state())).not.toContain("4242");
});
