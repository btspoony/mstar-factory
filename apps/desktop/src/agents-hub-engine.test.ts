import { expect, test } from "nsh/test";
import { AgentsHub } from "agents-hub";
import type { TrustFailureReason } from "agents-hub";
import {
  AGENTS_HUB_ENGINE_DESCRIPTOR,
  createAgentsHubClient,
  createAgentsHubEngine,
  recoveryCommand,
  recoveryCopy,
  type AgentsHubDiscoveryView,
  type AgentsHubEngineClient,
  type AgentsHubRuntimeView,
} from "./agents-hub-engine";
import * as agentsHubEngine from "./agents-hub-engine";
import { createEngineFlow, type EngineChoiceState, type FactoryJourney, type FactoryJourneyViewModel } from "./engine-flow";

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

function singleDiscovery(overrides: Partial<AgentsHubDiscoveryView> = {}): AgentsHubDiscoveryView {
  return discovery({
    runtimes: [CLAUDE],
    adaptations: [adaptation("claude")],
    ...overrides,
  });
}

function twoDiscovery(overrides: Partial<AgentsHubDiscoveryView> = {}): AgentsHubDiscoveryView {
  return discovery({
    runtimes: [CLAUDE, CODEX],
    adaptations: [adaptation("claude"), adaptation("codex")],
    ...overrides,
  });
}

interface EngineOptions {
  readonly retryDelayMs?: number;
  readonly onSetupComplete?: (entry: string) => void | boolean | Promise<void | boolean>;
}

function makeJourney(options: FakeClientOptions, engineOptions: EngineOptions = {}) {
  const fake = fakeClient(options);
  return { fake, journey: createAgentsHubEngine({ client: fake.client, ...engineOptions }).create() };
}

async function readyJourney(options: FakeClientOptions, engineOptions: EngineOptions = {}) {
  const made = makeJourney(options, engineOptions);
  made.journey.start();
  await settle();
  return made;
}

function fakeOpenHub(discovery: AgentsHubDiscoveryView) {
  return async () =>
    ({
      discover: async () => discovery,
      probeFor: async (_runtime: unknown, profile: string) => ({ profile }),
      close: async () => {},
    }) as unknown as AgentsHub;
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

test("shared recovery helpers expose the codex login command and concise Chinese copy", () => {
  expect(recoveryCommand("codex")).toBe("codex login");
  expect(recoveryCommand("kimi")).toBeNull();
  const copy = recoveryCopy("codex", "auth_unavailable");
  expect(copy).not.toBeNull();
  expect(copy!.title).toContain("Codex");
  expect(copy!.step).toContain("Codex");
  expect(copy!.step).toContain("登录");
  expect(copy!.step).not.toContain("Run `");
  expect(copy!.command).toBe("codex login");
  expect(recoveryCopy("codex", "ready")).toBeNull();
});

test("the engine descriptor never exposes an internal library name", () => {
  expect(AGENTS_HUB_ENGINE_DESCRIPTOR).toEqual({
    id: "agents-hub",
    label: "驱动引擎",
    optionLabel: "驱动引擎",
  });
  const engine = createAgentsHubEngine({ client: fakeClient({ discover: async () => discovery() }).client });
  expect(engine.descriptor).toEqual(AGENTS_HUB_ENGINE_DESCRIPTOR);
});

test("shared engine state display mapping keeps glyph, tone, status copy and scenario ready hint", () => {
  const module = agentsHubEngine as unknown as Record<string, unknown>;
  const status = module.ENGINE_STATUS as Readonly<Record<EngineChoiceState, string>> | undefined;
  const expectedStatus = {
    ready: "已就绪",
    pending: "待检测",
    checking: "检查中",
    auth_unavailable: "需登录",
    untrusted: "未通过信任",
    probe_failed: "探测失败",
  } as const;
  const states = Object.keys(expectedStatus) as EngineChoiceState[];
  expect(status).toEqual(expectedStatus);
  expect(typeof module.engineStateDisplay).toBe("function");
  const display = module.engineStateDisplay as (
    state: EngineChoiceState,
    hints?: Partial<Record<EngineChoiceState, string>>,
  ) => { readonly glyph: string; readonly tone: string; readonly text: string; readonly hint: string };
  const expectedDisplay = {
    ready: { glyph: "✓", tone: "text-positive" },
    pending: { glyph: "○", tone: "text-ink-dim" },
    checking: { glyph: "⋯", tone: "text-accent" },
    auth_unavailable: { glyph: "!", tone: "text-warn" },
    untrusted: { glyph: "■", tone: "text-danger" },
    probe_failed: { glyph: "×", tone: "text-danger" },
  } as const;
  for (const state of states) {
    const node = display(state);
    expect(node.glyph).toBe(expectedDisplay[state].glyph);
    expect(node.tone).toBe(expectedDisplay[state].tone);
    expect(node.text).toBe(status![state]);
    expect(node.text).toBe(expectedStatus[state]);
    expect(typeof node.hint === "string" && node.hint.length > 0).toBe(true);
  }
  expect(display("ready").hint).toBe("保存成功后，下次启动将直接进入工厂。");
  expect(display("ready", { ready: "确认应用后，将使用这个驱动引擎。" }).hint).toBe("确认应用后，将使用这个驱动引擎。");
});

test("start lists every discovered engine with official names and probes curated-priority engines", async () => {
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
  expect(journey.state().primaryAction).toMatchObject({ label: "进入工厂 →", enabled: false });
  expect(journey.state().secondaryAction?.label).toBe("停止检查");

  await settle();
  expect(notifications).toBeGreaterThanOrEqual(2);
  expect(fake.calls.discovers()).toBe(1);
  expect(fake.calls.probes).toEqual([
    { runtime: CLAUDE, profile: "agentic" },
    { runtime: CODEX, profile: "agentic" },
  ]);
  expect(fake.calls.closes()).toBe(1);
  expect(fake.calls.maxConcurrentProbes()).toBeLessThanOrEqual(2);

  const ready = journey.state();
  expect(ready).toMatchObject({
    title: "选择驱动引擎",
    stage: 0,
    busy: false,
    litFactory: false,
    finished: false,
    selectedEngine: null,
    empty: false,
  });
  expect(ready.choices.map((choice) => [choice.label, choice.state, choice.status, choice.selected])).toEqual([
    ["Claude Code", "ready", "已就绪", false],
    ["Codex", "ready", "已就绪", false],
  ]);
  expect(ready.primaryAction).toMatchObject({ label: "进入工厂 →", enabled: false });
  expect(ready.secondaryAction?.label).toBe("重新扫描");
  expect(ready.guide).toBeNull();

  choose(journey, "claude");
  const selected = journey.state();
  expect(selected).toMatchObject({
    title: "驱动引擎已就绪",
    stage: 2,
    litFactory: true,
    selectedEngine: "Claude Code",
  });
  expect(selected.choices.map((choice) => [choice.label, choice.selected])).toEqual([
    ["Claude Code", true],
    ["Codex", false],
  ]);
  expect(selected.primaryAction).toMatchObject({ label: "进入工厂 →", enabled: true });
  selected.primaryAction?.run();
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

test("probes by curated priority with at most two in flight and keeps entering disabled until ready", async () => {
  const gates = new Map<string, { readonly promise: Promise<void>; open(): void }>();
  for (const entry of ["claude", "codex", "dsh", "opencode"]) gates.set(entry, holdGate());
  const ordered = ["opencode", "dsh", "codex", "claude"].map((entry, index) => ({
    handle: `rt_${String(index + 1).repeat(32)}`,
    entry,
  }));
  const fake = fakeClient({
    discover: async () =>
      discovery({
        runtimes: ordered,
        adaptations: ordered.map((runtime) => adaptation(runtime.entry)),
      }),
    probeFor: async (runtime) => {
      await gates.get(runtime.entry)!.promise;
      return {};
    },
  });
  const journey = createAgentsHubEngine({ client: fake.client }).create();
  journey.start();
  await settle();

  expect(journey.state().choices.map((choice) => choice.id)).toEqual(["claude", "codex", "dsh", "opencode"]);
  expect(fake.calls.probes.map((call) => call.runtime.entry)).toEqual(["claude", "codex"]);
  expect(fake.calls.maxConcurrentProbes()).toBe(2);
  expect(journey.state().choices.map((choice) => [choice.id, choice.state, choice.selected])).toEqual([
    ["claude", "checking", false],
    ["codex", "checking", false],
    ["dsh", "pending", false],
    ["opencode", "pending", false],
  ]);
  expect(journey.state().primaryAction).toMatchObject({ label: "进入工厂 →", enabled: false });
  expect(journey.state().finished).toBe(false);

  gates.get("codex")!.open();
  await settle();
  expect(fake.calls.probes.map((call) => call.runtime.entry)).toEqual(["claude", "codex", "dsh"]);
  expect(fake.calls.maxConcurrentProbes()).toBe(2);

  gates.get("claude")!.open();
  await settle();
  expect(fake.calls.probes.map((call) => call.runtime.entry)).toEqual(["claude", "codex", "dsh", "opencode"]);
  expect(fake.calls.maxConcurrentProbes()).toBe(2);
  expect(journey.state().primaryAction).toMatchObject({ label: "进入工厂 →", enabled: false });

  gates.get("dsh")!.open();
  gates.get("opencode")!.open();
  await settle();
  expect(fake.calls.maxConcurrentProbes()).toBe(2);
  expect(journey.state().choices.map((choice) => [choice.id, choice.state])).toEqual([
    ["claude", "ready"],
    ["codex", "ready"],
    ["dsh", "ready"],
    ["opencode", "ready"],
  ]);
  expect(journey.state().finished).toBe(false);
  choose(journey, "claude");
  await settle();
  expect(journey.state()).toMatchObject({ title: "驱动引擎已就绪", selectedEngine: "Claude Code" });
  expect(journey.state().primaryAction).toMatchObject({ label: "进入工厂 →", enabled: true });
});

test("rescanning while two probes are in flight never exceeds two real probes", async () => {
  const gates = new Map<string, { readonly promise: Promise<void>; open(): void }>();
  for (const entry of ["claude", "codex", "dsh", "opencode"]) gates.set(entry, holdGate());
  const ordered = ["opencode", "dsh", "codex", "claude"].map((entry, index) => ({
    handle: `rt_${String(index + 1).repeat(32)}`,
    entry,
  }));
  const fake = fakeClient({
    discover: async () =>
      discovery({
        runtimes: ordered,
        adaptations: ordered.map((runtime) => adaptation(runtime.entry)),
      }),
    probeFor: async (runtime) => {
      await gates.get(runtime.entry)!.promise;
      return {};
    },
  });
  const journey = createAgentsHubEngine({ client: fake.client }).create();
  journey.start();
  await settle();
  expect(fake.calls.probes.map((call) => call.runtime.entry)).toEqual(["claude", "codex"]);

  journey.state().secondaryAction?.run();
  await settle();
  expect(fake.calls.maxConcurrentProbes()).toBeLessThanOrEqual(2);
  expect(fake.calls.probes.map((call) => call.runtime.entry)).toEqual(["claude", "codex"]);

  gates.get("codex")!.open();
  await settle();
  expect(fake.calls.maxConcurrentProbes()).toBeLessThanOrEqual(2);
  expect(fake.calls.probes.map((call) => call.runtime.entry)).toEqual(["claude", "codex", "claude"]);

  gates.get("claude")!.open();
  gates.get("dsh")!.open();
  gates.get("opencode")!.open();
  await settle();
  expect(fake.calls.maxConcurrentProbes()).toBeLessThanOrEqual(2);
  expect(journey.state().choices.map((choice) => [choice.id, choice.state])).toEqual([
    ["claude", "ready"],
    ["codex", "ready"],
    ["dsh", "ready"],
    ["opencode", "ready"],
  ]);
});

test("switching to a ready engine keeps its state without re-probing", async () => {
  const { fake, journey } = await readyJourney({ discover: async () => twoDiscovery() });
  choose(journey, "codex");
  await settle();
  expect(journey.state().selectedEngine).toBe("Codex");
  expect(fake.calls.probes.map((call) => call.runtime.entry)).toEqual(["claude", "codex"]);
  choose(journey, "claude");
  expect(journey.state().selectedEngine).toBe("Claude Code");
  expect(fake.calls.probes.map((call) => call.runtime.entry)).toEqual(["claude", "codex"]);
});

test("auth recovery names the exact engine while other discovered engines stay clickable", async () => {
  const { fake, journey } = await readyJourney({
    discover: async () => twoDiscovery(),
    probeFor: async (runtime) => {
      if (runtime.entry === "claude") throw { code: "HOST_AUTH_UNAVAILABLE", message: "fixture auth" };
      return {};
    },
  });

  expect(journey.state()).toMatchObject({ selectedEngine: null, guide: null });
  expect(journey.state().primaryAction).toMatchObject({ label: "进入工厂 →", enabled: false });
  choose(journey, "claude");
  const blocked = journey.state();
  expect(blocked.title).toBe("选择驱动引擎");
  expect(blocked.selectedEngine).toBe("Claude Code");
  expect(blocked.primaryAction).toMatchObject({ label: "进入工厂 →", enabled: false });
  expect(blocked.choices.map((choice) => [choice.label, choice.state, choice.status])).toEqual([
    ["Claude Code", "auth_unavailable", "需登录"],
    ["Codex", "ready", "已就绪"],
  ]);
  expect(blocked.guide?.title).toContain("Claude Code");
  expect(blocked.guide?.title).toContain("登录");
  expect(blocked.guide?.steps.map((step) => step.detail).join("\n")).toContain("Claude Code");
  expect(blocked.guide?.action?.label).toBe("重新检查 Claude Code");

  choose(journey, "codex");
  await settle();
  expect(journey.state()).toMatchObject({ title: "驱动引擎已就绪", selectedEngine: "Codex" });
  expect(journey.state().primaryAction).toMatchObject({ label: "进入工厂 →", enabled: true });
  expect(journey.state().guide).toBeNull();
  expect(fake.calls.probes.map((call) => call.runtime.entry)).toEqual(["claude", "codex"]);
});

test("probe-failed and untrusted recovery name the engine and keep other engines clickable", async () => {
  const failed = fakeClient({
    discover: async () => twoDiscovery(),
    probeFor: async (runtime) => {
      if (runtime.entry === "claude") throw { code: "PROBE_FAILED", message: "fixture probe" };
      return {};
    },
  });
  const failedJourney = createAgentsHubEngine({ client: failed.client, retryDelayMs: 0 }).create();
  failedJourney.start();
  await settle();
  expect(failedJourney.state().choices[0]).toMatchObject({
    label: "Claude Code",
    state: "probe_failed",
    status: "探测失败",
  });
  expect(failedJourney.state().guide).toBeNull();
  choose(failedJourney, "claude");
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
  const initial = untrustedJourney.state();
  expect(initial).toMatchObject({ title: "选择驱动引擎", selectedEngine: null, guide: null });
  expect(initial.choices.map((choice) => [choice.label, choice.state, choice.selected])).toEqual([
    ["Kimi Code", "untrusted", false],
    ["DeepSeek Harness", "probe_failed", false],
  ]);
  expect(initial.primaryAction).toMatchObject({ enabled: false });
  choose(untrustedJourney, "kimi");
  const blocked = untrustedJourney.state();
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
  const { journey } = await readyJourney({
    discover: async () => twoDiscovery(),
    probeFor: async (runtime) => {
      if (runtime.entry === "claude") throw { code: "UNTRUSTED_FILE", message: "fixture untrusted" };
      return {};
    },
  });
  expect(journey.state().choices[0]).toMatchObject({
    label: "Claude Code",
    state: "untrusted",
    status: "未通过信任",
  });
  choose(journey, "claude");
  expect(journey.state().guide?.title).toContain("Claude Code");
  expect(journey.state().guide?.title).toContain("信任");
  expect(journey.state().choices[1]).toMatchObject({ label: "Codex", state: "ready", selected: false });
});

test("an UNTRUSTED_FILE trustReason appends fixed safe guidance without leaking host details or retrying", async () => {
  const { fake, journey } = await readyJourney({
    discover: async () => singleDiscovery(),
    probeFor: async () => {
      throw {
        code: "UNTRUSTED_FILE",
        message: "/Users/example/.secret pid 4242",
        trustReason: "world_writable",
      };
    },
  });
  expect(journey.state().choices[0]).toMatchObject({ label: "Claude Code", state: "untrusted", status: "未通过信任" });
  choose(journey, "claude");
  expect(journey.state().guide?.title).toContain("Claude Code");
  expect(journey.state().guide?.title).toContain("信任");
  expect(journey.state().guide?.steps.map((step) => step.detail)).toContain(
    "该引擎入口对其他用户可写，请收紧写权限，仅保留当前用户可写。",
  );
  const copy = userFacingCopy(journey.state());
  expect(copy).not.toContain("/Users/");
  expect(copy).not.toContain("4242");
  expect(copy).not.toContain(".secret");
  expect(fake.calls.probes).toHaveLength(1);
});

const ALL_TRUST_REASON_CASES: readonly (readonly [TrustFailureReason, string])[] = [
  ["unreadable", "无法读取该引擎的入口文件，请确认文件存在且当前用户可读。"],
  ["not_regular_file", "该引擎的入口不是普通文件，请改用真实的普通可执行文件。"],
  ["not_executable", "该引擎入口缺少可执行权限，请添加可执行权限后重试。"],
  ["world_writable", "该引擎入口对其他用户可写，请收紧写权限，仅保留当前用户可写。"],
  ["foreign_owner", "该引擎入口归属于其他用户，请确认文件归属为当前用户后重试。"],
  ["identity_unobservable", "无法确认该引擎入口的文件身份，请检查入口文件状态后重试。"],
  ["identity_changed", "该引擎入口在检查期间发生变化，请确认入口未被替换后重新检查。"],
  ["shebang_chain_too_deep", "该引擎入口的解释器链过深，请使用更直接的解释器启动入口。"],
  ["shebang_line_too_long", "该引擎入口的首行脚本声明过长，请缩短首行解释器声明。"],
  ["shebang_not_utf8", "该引擎入口的首行脚本声明编码无效，请将其改为有效的 UTF-8 文本。"],
  ["empty_shebang", "该引擎入口缺少有效的脚本解释器声明，请修正首行脚本声明。"],
  ["shebang_not_absolute", "该引擎入口的脚本解释器路径不是绝对路径，请改用绝对路径的解释器。"],
  ["dacl_unreadable", "无法读取该引擎入口的访问控制列表，请检查文件访问控制设置。"],
  ["untrusted_dacl", "该引擎入口的访问控制列表未通过信任检查，请收紧文件访问控制权限。"],
  ["untrusted_owner", "该引擎入口的所有者未通过信任检查，请确认文件归属为可信用户。"],
  ["unsupported_platform", "当前平台不支持该信任检查方式，请在受支持的平台上使用可信入口。"],
];

test("each of the 16 trustReason literals maps to its own fixed guidance step", async () => {
  expect(ALL_TRUST_REASON_CASES).toHaveLength(16);
  const seen = new Set<string>();
  for (const [trustReason, expected] of ALL_TRUST_REASON_CASES) {
    const { journey } = await readyJourney({
      discover: async () => singleDiscovery(),
      probeFor: async () => {
        throw { code: "UNTRUSTED_FILE", message: "fixture untrusted", trustReason };
      },
    });
    expect(journey.state().choices[0]).toMatchObject({ state: "untrusted", status: "未通过信任" });
    choose(journey, "claude");
    expect(journey.state().guide?.steps).toHaveLength(3);
    const detail = journey.state().guide?.steps[2]?.detail ?? "";
    expect(detail).toBe(expected);
    expect(seen.has(detail)).toBe(false);
    seen.add(detail);
  }
  expect(seen.size).toBe(16);
});

test("an UNTRUSTED_FILE refusal without trustReason keeps the two fixed guide steps", async () => {
  const { journey } = await readyJourney({
    discover: async () => singleDiscovery(),
    probeFor: async () => {
      throw { code: "UNTRUSTED_FILE", message: "fixture untrusted" };
    },
  });
  expect(journey.state().choices[0]).toMatchObject({ state: "untrusted" });
  choose(journey, "claude");
  expect(journey.state().guide?.steps).toHaveLength(2);
});

test("the default client prefers discoverSummary and forwards doctor with probe enabled", async () => {
  let doctorArgs: unknown = null;
  const openHub = async () =>
    ({
      discover: async () => {
        throw new Error("should not call discover when discoverSummary exists");
      },
      discoverSummary: async () => [
        {
          entry: "claude",
          status: "verified",
          runtime: CLAUDE,
          adaptation: adaptation("claude", ["agentic"], "catalog"),
          profileBindings: [],
          hostAuth: "ready",
          catalogTier: "catalog",
        },
        {
          entry: "dsh",
          status: "untrusted",
          trustFailureReason: "world_writable",
          adaptation: adaptation("dsh", ["agentic"], "unavailable"),
          profileBindings: [],
          hostAuth: "unobserved",
          catalogTier: "unavailable",
        },
        {
          entry: "codex",
          status: "not_installed",
          adaptation: adaptation("codex", ["agentic"], "unavailable"),
          profileBindings: [],
          hostAuth: "unobserved",
          catalogTier: "unavailable",
        },
        {
          entry: "kimi",
          status: "probe_failed",
          adaptation: adaptation("kimi", ["agentic"], "unavailable"),
          profileBindings: [],
          hostAuth: "unobserved",
          catalogTier: "unavailable",
        },
      ],
      doctor: async (opts: unknown) => {
        doctorArgs = opts;
        return { entries: [] };
      },
      probeFor: async (_runtime: unknown, profile: string) => ({ profile }),
      close: async () => {},
    }) as unknown as AgentsHub;
  const client = createAgentsHubClient(openHub);
  expect(await client.discover()).toEqual({
    runtimes: [CLAUDE],
    notInstalled: ["codex"],
    untrusted: ["dsh"],
    probeFailed: ["kimi"],
    untrustedReasons: [{ entry: "dsh", reason: "untrusted_executable", trustReason: "world_writable" }],
    adaptations: [
      { entry: "claude", supportedProfiles: ["agentic"], catalogTier: "catalog" },
      { entry: "dsh", supportedProfiles: ["agentic"], catalogTier: "unavailable" },
      { entry: "codex", supportedProfiles: ["agentic"], catalogTier: "unavailable" },
      { entry: "kimi", supportedProfiles: ["agentic"], catalogTier: "unavailable" },
    ],
  });
  expect(await client.doctor?.("claude")).toEqual({ entries: [] });
  expect(doctorArgs).toEqual({ probe: true, entry: "claude" });
  await client.close?.();
});

test("0-installed shows the curated six, the full 26 list and gates entering the factory", async () => {
  const { fake, journey } = await readyJourney({
    discover: async () => discovery({ notInstalled: ["claude", "codex"] }),
  });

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
  expect(empty.primaryAction).toMatchObject({ label: "进入工厂 →", enabled: false });
  expect(empty.secondaryAction?.label).toBe("重新扫描");
  expect(empty.guide?.title).toBe("未找到可用的驱动引擎");
  const guidance = empty.guide?.steps.map((step) => step.detail).join("\n") ?? "";
  expect(guidance).toContain("重新扫描");
  expect(guidance).not.toContain("ACP");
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

test("lifecycle returns recheck blocking answers without re-probing ready or entered engines", async () => {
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

  const { fake: ready, journey: readyFlow } = await readyJourney({
    discover: async () => singleDiscovery(),
  });
  expect(readyFlow.state()).toMatchObject({ selectedEngine: null, primaryAction: { enabled: false } });
  choose(readyFlow, "claude");
  expect(readyFlow.state().title).toBe("驱动引擎已就绪");
  readyFlow.setFocused(true);
  expect(readyFlow.state().busy).toBe(false);
  expect(ready.calls.discovers()).toBe(1);
  await settle();
  readyFlow.state().primaryAction?.run();
  expect(readyFlow.state().finished).toBe(true);
  readyFlow.setFocused(true);
  await settle();
  expect(ready.calls.discovers()).toBe(1);
});

test("a blocking lifecycle return rechecks the selected second engine and keeps it selected", async () => {
  const { fake, journey } = await readyJourney(
    {
      discover: async () => twoDiscovery(),
      probeFor: async (runtime) => {
        if (runtime.entry === "codex") throw { code: "PROBE_FAILED", message: "fixture codex" };
        return {};
      },
    },
    { retryDelayMs: 0 },
  );
  expect(journey.state()).toMatchObject({ selectedEngine: null, guide: null });
  choose(journey, "codex");
  await settle();
  expect(journey.state().title).toBe("选择驱动引擎");
  expect(journey.state().guide?.title).toContain("Codex");

  journey.setFocused(false);
  journey.setFocused(true);
  expect(journey.state().busy).toBe(true);
  await settle();
  expect(fake.calls.probes.map((call) => call.runtime.entry)).toEqual([
    "claude",
    "codex",
    "codex",
    "codex",
    "claude",
    "codex",
  ]);
  expect(journey.state().selectedEngine).toBe("Codex");
  expect(journey.state().guide?.title).toContain("Codex");
  expect(journey.state().guide?.title).not.toContain("Claude Code");
});

test("a discovery failure renders honest top-level recovery without inventing an engine", async () => {
  const { journey: authJourney } = await readyJourney({
    discover: async () => {
      throw { code: "HOST_AUTH_UNAVAILABLE", message: "fixture auth" };
    },
  });
  expect(authJourney.state().title).toBe("宿主认证不可用");
  expect(authJourney.state().needsAttention).toBe(true);
  expect(authJourney.state().choices).toEqual([]);
  expect(authJourney.state().primaryAction).toMatchObject({ label: "进入工厂 →", enabled: false });
  expect(authJourney.state().guide?.title).toBe("宿主认证不可用");

  const { journey: brokenJourney } = await readyJourney({
    discover: async () => {
      throw { code: "INTERNAL", message: "fixture discovery failure" };
    },
  });
  expect(brokenJourney.state().title).toBe("驱动引擎探测失败");
  expect(brokenJourney.state().guide?.title).toBe("驱动引擎探测失败");
});

test("stop, reset and dispose invalidate pending discovery and probe results", async () => {
  const stopGate = holdGate();
  const stopping = fakeClient({
    discover: async () => {
      await stopGate.promise;
      return singleDiscovery();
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
      return singleDiscovery();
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
    discover: async () => singleDiscovery(),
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
  const { journey } = await readyJourney({
    discover: async () => twoDiscovery(),
    probeFor: async (runtime) => {
      if (runtime.entry === "claude") throw { code: "HOST_AUTH_UNAVAILABLE", message: "fixture auth" };
      return {};
    },
  });
  choose(journey, "claude");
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
  expect(journey.state().guide?.steps[0]?.command).toBe("claude");
});

test("recovery guides expose the prototype login and check commands for blocked engines", async () => {
  const { journey } = await readyJourney({
    discover: async () =>
      discovery({
        runtimes: [
          { handle: `rt_${"d".repeat(32)}`, entry: "codex" },
          { handle: `rt_${"e".repeat(32)}`, entry: "cursor-agent" },
        ],
        adaptations: [adaptation("codex"), adaptation("cursor-agent")],
      }),
    probeFor: async () => {
      throw { code: "HOST_AUTH_UNAVAILABLE", message: "fixture auth" };
    },
  });
  choose(journey, "codex");
  expect(journey.state().guide?.steps[0]?.command).toBe("codex login");
  expect(journey.state().guide?.steps[1]?.detail).toContain("右侧其他驱动引擎");
  choose(journey, "cursor-agent");
  expect(journey.state().guide?.steps[0]?.command).toBe("cursor-agent login");

  const blocked = fakeClient({
    discover: async () => discovery({ untrusted: ["qwen"], probeFailed: ["gemini"] }),
  });
  const blockedJourney = createAgentsHubEngine({ client: blocked.client }).create();
  blockedJourney.start();
  await settle();
  choose(blockedJourney, "qwen");
  expect(blockedJourney.state().guide?.steps[0]?.command).toBe("command -v qwen");
  choose(blockedJourney, "gemini");
  expect(blockedJourney.state().guide?.steps[0]?.command).toBe("command -v gemini");
});

test("enterFactory reports the selected entry before finishing and reset re-enters onboarding cleanly", async () => {
  const completed: { entry: string; finishedAtCallback: boolean }[] = [];
  const fake = fakeClient({ discover: async () => twoDiscovery() });
  const journey = createAgentsHubEngine({
    client: fake.client,
    onSetupComplete: (entry) => {
      completed.push({ entry, finishedAtCallback: journey.state().finished });
    },
  }).create();
  journey.start();
  await settle();
  choose(journey, "codex");
  await settle();
  expect(journey.state().selectedEngineId).toBe("codex");
  journey.state().primaryAction?.run();
  expect(completed).toEqual([{ entry: "codex", finishedAtCallback: false }]);
  expect(journey.state()).toMatchObject({ finished: true, selectedEngineId: "codex", selectedEngine: "Codex" });

  journey.reset();
  expect(journey.state()).toMatchObject({
    title: "检查已停止",
    busy: false,
    finished: false,
    selectedEngineId: null,
    choices: [],
  });
  await settle();
  expect(fake.calls.discovers()).toBe(1);
  journey.start();
  expect(journey.state()).toMatchObject({ title: "正在扫描本机驱动引擎", busy: true, finished: false });
  await settle();
  expect(fake.calls.discovers()).toBe(2);
  expect(fake.calls.probes.map((call) => call.runtime.entry)).toEqual(["claude", "codex", "claude", "codex"]);
  expect(journey.state()).toMatchObject({
    title: "选择驱动引擎",
    finished: false,
    selectedEngine: null,
    selectedEngineId: null,
  });
  choose(journey, "claude");
  expect(journey.state()).toMatchObject({
    title: "驱动引擎已就绪",
    selectedEngine: "Claude Code",
    selectedEngineId: "claude",
  });
});

test("an async setup write failure keeps the page, exposes a Chinese error and retries to finish", async () => {
  let attempts = 0;
  const { journey } = await readyJourney(
    { discover: async () => singleDiscovery() },
    {
      onSetupComplete: async () => {
        attempts += 1;
        return attempts > 1;
      },
    },
  );

  choose(journey, "claude");
  await settle();
  journey.state().primaryAction?.run();
  expect(journey.state().finished).toBe(false);
  await settle();
  const failed = journey.state();
  expect(failed.finished).toBe(false);
  expect(failed.selectedEngineId).toBe("claude");
  expect(failed.guide?.title).toContain("无法保存偏好设置");
  expect(failed.guide?.action).toBeUndefined();
  expect(failed.guide?.steps).toEqual([]);
  expect(failed.primaryAction).toMatchObject({ label: "重试保存", enabled: true });

  failed.primaryAction?.run();
  await settle();
  expect(attempts).toBe(2);
  expect(journey.state()).toMatchObject({ finished: true, selectedEngineId: "claude" });
});

test("a rejected setup write keeps the page and offers retry", async () => {
  let attempts = 0;
  const { journey } = await readyJourney(
    { discover: async () => singleDiscovery() },
    {
      onSetupComplete: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("disk full");
        return true;
      },
    },
  );

  choose(journey, "claude");
  await settle();
  journey.state().primaryAction?.run();
  await settle();
  expect(journey.state().finished).toBe(false);
  expect(journey.state().guide?.title).toContain("无法保存偏好设置");
  expect(journey.state().primaryAction).toMatchObject({ label: "重试保存", enabled: true });

  journey.state().primaryAction?.run();
  await settle();
  expect(journey.state().finished).toBe(true);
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
  expect(journey.state().selectedCatalogTier).toBeNull();
  choose(journey, "claude");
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
  const openHub = fakeOpenHub({
    runtimes: [CLAUDE, CODEX, PI, GEMINI],
    notInstalled: [],
    untrusted: [],
    probeFailed: [],
    adaptations: [
      adaptation("claude", ["agentic"], "catalog"),
      adaptation("codex", ["agentic"], "default_only"),
      adaptation("pi", ["agentic"], "session_advertised"),
      adaptation("gemini", ["agentic"]),
    ],
  });
  const journey = createAgentsHubEngine({ client: createAgentsHubClient(openHub) }).create();
  journey.start();
  await settle();
  expect(journey.state().selectedCatalogTier).toBeNull();
  choose(journey, "claude");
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

test("transient probe failures retry once then settle ready or probe_failed", async () => {
  for (const [successOn, state, status] of [
    [2, "ready", "已就绪"],
    [null, "probe_failed", "探测失败"],
  ] as const) {
    let probes = 0;
    const { journey } = await readyJourney(
      {
        discover: async () => singleDiscovery(),
        probeFor: async () => {
          probes += 1;
          if (probes !== successOn) throw { code: "PROBE_FAILED", message: "fixture transient" };
          return {};
        },
      },
      { retryDelayMs: 0 },
    );
    expect(probes).toBe(2);
    expect(journey.state().choices[0]).toMatchObject({ id: "claude", state, status });
  }
});

test("auth and untrusted probe refusals never retry", async () => {
  for (const [code, state] of [
    ["HOST_AUTH_UNAVAILABLE", "auth_unavailable"],
    ["UNTRUSTED_FILE", "untrusted"],
  ] as const) {
    let probes = 0;
    const { journey } = await readyJourney(
      {
        discover: async () => singleDiscovery(),
        probeFor: async () => {
          probes += 1;
          throw { code, message: "fixture refusal" };
        },
      },
      { retryDelayMs: 0 },
    );
    expect(probes).toBe(1);
    expect(journey.state().choices[0]).toMatchObject({ state });
  }
});

test("disposed or stale probe operations abort without retrying", async () => {
  for (const mode of ["dispose", "reset"] as const) {
    const gate = holdGate();
    let probes = 0;
    const fake = fakeClient({
      discover: async () => singleDiscovery(),
      probeFor: async () => {
        probes += 1;
        await gate.promise;
        throw { code: "PROBE_FAILED", message: "fixture transient" };
      },
    });
    const journey = createAgentsHubEngine({ client: fake.client, retryDelayMs: 0 }).create();
    journey.start();
    await settle();
    expect(probes).toBe(1);
    if (mode === "dispose") journey.dispose();
    else journey.reset();
    gate.open();
    await settle();
    expect(probes).toBe(1);
  }
});

test("the default client forwards sanitized discovery failure reason categories", async () => {
  const openHub = fakeOpenHub({
    runtimes: [],
    notInstalled: [],
    untrusted: ["dsh"],
    probeFailed: ["claude"],
    probeFailedReasons: [{ entry: "claude", reason: "probe_timeout" }],
    untrustedReasons: [{ entry: "dsh", reason: "untrusted_executable" }],
    adaptations: [],
  });
  const view = await createAgentsHubClient(openHub).discover();
  expect(view.probeFailedReasons).toEqual([{ entry: "claude", reason: "probe_timeout" }]);
  expect(view.untrustedReasons).toEqual([{ entry: "dsh", reason: "untrusted_executable" }]);

  const openHubWithTrust = fakeOpenHub({
    runtimes: [],
    notInstalled: [],
    untrusted: ["dsh"],
    probeFailed: [],
    untrustedReasons: [
      { entry: "dsh", reason: "untrusted_executable", trustReason: "world_writable" },
    ],
    adaptations: [],
  });
  const withTrust = await createAgentsHubClient(openHubWithTrust).discover();
  expect(withTrust.untrustedReasons).toEqual([
    { entry: "dsh", reason: "untrusted_executable", trustReason: "world_writable" },
  ]);
});

test("discovery-untrusted engines carry trustReason and show fixed safe guidance without leaking host details", async () => {
  const withTrust = await readyJourney({
    discover: async () =>
      discovery({
        untrusted: ["dsh"],
        untrustedReasons: [
          { entry: "dsh", reason: "untrusted_executable", trustReason: "world_writable" },
        ],
      }),
  });
  expect(withTrust.journey.state().choices[0]).toMatchObject({
    label: "DeepSeek Harness",
    state: "untrusted",
    status: "未通过信任",
  });
  expect(withTrust.journey.state().guide).toBeNull();
  choose(withTrust.journey, "dsh");
  expect(withTrust.journey.state().guide?.title).toContain("DeepSeek Harness");
  expect(withTrust.journey.state().guide?.steps.map((step) => step.detail)).toContain(
    "该引擎入口对其他用户可写，请收紧写权限，仅保留当前用户可写。",
  );
  expect(withTrust.journey.state().guide?.steps).toHaveLength(3);
  expect(withTrust.fake.calls.probes).toHaveLength(0);
  const copy = userFacingCopy(withTrust.journey.state());
  expect(copy).not.toContain("/Users/");
  expect(copy).not.toContain("4242");
  expect(copy).not.toContain(".secret");

  const withoutTrust = await readyJourney({
    discover: async () =>
      discovery({
        untrusted: ["dsh"],
        untrustedReasons: [{ entry: "dsh", reason: "untrusted_executable" }],
      }),
  });
  expect(withoutTrust.journey.state().choices[0]).toMatchObject({ state: "untrusted" });
  expect(withoutTrust.journey.state().guide).toBeNull();
  choose(withoutTrust.journey, "dsh");
  expect(withoutTrust.journey.state().guide?.steps).toHaveLength(2);
});

test("HANDLE_CLOSED from a disposed hub or session maps cleanly to probe failure", async () => {
  const { journey: discoverJourney } = await readyJourney({
    discover: async () => {
      throw { code: "HANDLE_CLOSED", message: "/Users/example/.secret pid 4242", promptDispatched: false };
    },
  });
  expect(discoverJourney.state().title).toBe("驱动引擎探测失败");
  expect(userFacingCopy(discoverJourney.state())).not.toContain("/Users/");
  expect(userFacingCopy(discoverJourney.state())).not.toContain("4242");

  const closedProbe = fakeClient({
    discover: async () => singleDiscovery(),
    probeFor: async () => {
      throw { code: "HANDLE_CLOSED", message: "/Users/example/.secret pid 4242", promptDispatched: false };
    },
  });
  const probeJourney = createAgentsHubEngine({ client: closedProbe.client, retryDelayMs: 0 }).create();
  probeJourney.start();
  await settle();
  expect(probeJourney.state().choices[0]).toMatchObject({ state: "probe_failed", status: "探测失败" });
  expect(userFacingCopy(probeJourney.state())).not.toContain("/Users/");
  expect(userFacingCopy(probeJourney.state())).not.toContain("4242");
});
