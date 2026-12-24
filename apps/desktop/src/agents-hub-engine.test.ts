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
import { createEngineFlow } from "./engine-flow";

const CLAUDE: AgentsHubRuntimeView = { handle: `rt_${"a".repeat(32)}`, entry: "claude" };
const CODEX: AgentsHubRuntimeView = { handle: `rt_${"b".repeat(32)}`, entry: "codex" };
const PI: AgentsHubRuntimeView = { handle: `rt_${"c".repeat(32)}`, entry: "pi" };

function adaptation(entry: string, supportedProfiles: readonly string[]) {
  return { entry, supportedProfiles };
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
  let discovers = 0;
  let closes = 0;
  const client: AgentsHubEngineClient = {
    async discover() {
      discovers += 1;
      return await options.discover();
    },
    async probeFor(runtime, profile) {
      probes.push({ runtime, profile });
      if (options.probeFor) return await options.probeFor(runtime, profile);
      return { profile };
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
    },
  };
}

async function settle(turns = 40): Promise<void> {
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

test("the engine descriptor names the Agents Hub option once", () => {
  expect(AGENTS_HUB_ENGINE_DESCRIPTOR).toEqual({
    id: "agents-hub",
    label: "Agents Hub",
    optionLabel: "Agents Hub / 外部 Harness",
  });
  const engine = createAgentsHubEngine({ client: fakeClient({ discover: async () => discovery() }).client });
  expect(engine.descriptor).toEqual(AGENTS_HUB_ENGINE_DESCRIPTOR);
});

test("start discovers once, probes the agentic runtime, closes and enters the factory", async () => {
  const fake = fakeClient({
    discover: async () =>
      discovery({
        runtimes: [CLAUDE, PI],
        adaptations: [adaptation("claude", ["agentic"]), adaptation("pi", ["pure_reasoning"])],
      }),
  });
  const journey = createAgentsHubEngine({ client: fake.client }).create();
  let notifications = 0;
  journey.subscribe(() => {
    notifications += 1;
  });

  expect(journey.state().title).toBe("准备检查外部 Harness");
  journey.start();
  journey.start();
  expect(journey.state()).toMatchObject({ title: "正在检查外部 Harness", busy: true });
  expect(journey.state().primaryAction?.label).toBeUndefined();
  expect(journey.state().secondaryAction?.label).toBe("停止检查");

  await settle();
  expect(notifications).toBeGreaterThanOrEqual(2);
  expect(fake.calls.discovers()).toBe(1);
  expect(fake.calls.probes).toEqual([{ runtime: CLAUDE, profile: "agentic" }]);
  expect(fake.calls.closes()).toBe(1);

  const ready = journey.state();
  expect(ready).toMatchObject({
    title: "外部 Harness 已就绪",
    stage: 2,
    busy: false,
    litFactory: true,
    finished: false,
  });
  expect(ready.rows).toEqual([
    { id: "harness", label: "外部 Harness", purpose: "运行 Foreman 脑", state: "verified", status: "claude 已就绪" },
  ]);
  expect(ready.guide?.title).toBe("外部 Harness 已就绪");
  expect(ready.guide?.steps[0]?.detail).toContain("claude");
  expect(ready.guide?.action?.label).toBe("重新检查");
  expect(ready.primaryAction?.label).toBe("进入工厂");
  expect(ready.secondaryAction).toBeNull();

  ready.primaryAction?.run();
  const finished = journey.state();
  expect(finished.title).toBe("已完成设置");
  expect(finished.finished).toBe(true);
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
  expect(flow.state().title).toBe("未找到可用的外部 Harness");
  flow.dispose();
});

test("no runtimes renders read-only Chinese guidance with external Harness options and recheck", async () => {
  const fake = fakeClient({ discover: async () => discovery({ notInstalled: ["claude", "codex"] }) });
  const journey = createAgentsHubEngine({ client: fake.client }).create();
  journey.start();
  await settle();

  const view = journey.state();
  expect(view.title).toBe("未找到可用的外部 Harness");
  expect(view.needsAttention).toBe(true);
  expect(view.rows[0]).toMatchObject({ id: "harness", state: "attention", status: "未找到" });
  expect(view.guide?.steps).toEqual([
    {
      detail:
        "请先安装任一支持 ACP 的外部 Harness，例如 Claude Code、Codex、Pi 或 OMP（请从各自官方网站安装并完成登录）。",
    },
    { detail: "安装完成后点击“重新检查”。" },
  ]);
  expect(view.guide?.steps.every((step) => step.command === undefined)).toBe(true);
  expect(view.primaryAction?.label).toBe("重新检查");
  expect(view.secondaryAction).toBeNull();

  view.primaryAction?.run();
  expect(journey.state().busy).toBe(true);
  await settle();
  expect(fake.calls.discovers()).toBe(2);
  expect(fake.calls.closes()).toBe(2);
});

test("untrusted runtimes win over the empty state", async () => {
  const fake = fakeClient({ discover: async () => discovery({ untrusted: ["claude"] }) });
  const journey = createAgentsHubEngine({ client: fake.client }).create();
  journey.start();
  await settle();

  const view = journey.state();
  expect(view.title).toBe("外部 Harness 未通过信任检查");
  expect(view.rows[0]).toMatchObject({ state: "attention", status: "未通过信任检查" });
  expect(view.guide?.steps[0]?.detail).toContain("claude");
  expect(view.guide?.steps[0]?.detail).toContain("信任检查");
});

test("a discovery probe failure renders probe-failed and discovery auth refusal renders auth-unavailable", async () => {
  const failed = fakeClient({
    discover: async () => discovery({ probeFailed: ["claude"] }),
  });
  const failedJourney = createAgentsHubEngine({ client: failed.client }).create();
  failedJourney.start();
  await settle();
  expect(failedJourney.state().title).toBe("外部 Harness 探测失败");
  expect(failedJourney.state().rows[0]).toMatchObject({ state: "attention", status: "探测失败" });
  expect(failedJourney.state().guide?.steps[0]?.detail).toContain("claude");

  const auth = fakeClient({
    discover: async () => {
      throw { code: "HOST_AUTH_UNAVAILABLE", message: "fixture auth" };
    },
  });
  const authJourney = createAgentsHubEngine({ client: auth.client }).create();
  authJourney.start();
  await settle();
  expect(authJourney.state().title).toBe("宿主认证不可用");
  expect(authJourney.state().rows[0]).toMatchObject({ state: "attention", status: "认证不可用" });

  const broken = fakeClient({
    discover: async () => {
      throw { code: "INTERNAL", message: "fixture discovery failure" };
    },
  });
  const brokenJourney = createAgentsHubEngine({ client: broken.client }).create();
  brokenJourney.start();
  await settle();
  expect(brokenJourney.state().title).toBe("外部 Harness 探测失败");
});

test("probe refusal maps HOST_AUTH_UNAVAILABLE to auth-unavailable and others to probe-failed", async () => {
  const auth = fakeClient({
    discover: async () =>
      discovery({ runtimes: [CLAUDE], adaptations: [adaptation("claude", ["agentic"])] }),
    probeFor: async () => {
      throw { code: "HOST_AUTH_UNAVAILABLE", message: "fixture auth" };
    },
  });
  const authJourney = createAgentsHubEngine({ client: auth.client }).create();
  authJourney.start();
  await settle();
  expect(authJourney.state().title).toBe("宿主认证不可用");
  expect(authJourney.state().guide?.steps[0]?.detail).toContain("claude");
  expect(authJourney.state().guide?.steps[1]?.detail).toContain("登录");

  const failed = fakeClient({
    discover: async () =>
      discovery({ runtimes: [CLAUDE], adaptations: [adaptation("claude", ["agentic"])] }),
    probeFor: async () => {
      throw { code: "PROBE_FAILED", message: "fixture probe" };
    },
  });
  const failedJourney = createAgentsHubEngine({ client: failed.client }).create();
  failedJourney.start();
  await settle();
  expect(failedJourney.state().title).toBe("外部 Harness 探测失败");
  expect(failedJourney.state().guide?.steps[0]?.detail).toContain("claude");
});

test("multiple agentic runtimes offer switching to the next Harness", async () => {
  const fake = fakeClient({
    discover: async () =>
      discovery({
        runtimes: [CLAUDE, CODEX, PI],
        adaptations: [
          adaptation("claude", ["agentic"]),
          adaptation("codex", ["agentic"]),
          adaptation("pi", ["pure_reasoning"]),
        ],
      }),
  });
  const journey = createAgentsHubEngine({ client: fake.client }).create();
  journey.start();
  await settle();
  expect(journey.state().rows[0]?.status).toBe("claude 已就绪");
  expect(journey.state().primaryAction?.label).toBe("进入工厂");
  expect(journey.state().secondaryAction?.label).toBe("改用下一个 Harness");
  expect(journey.state().guide?.action?.label).toBe("重新检查");

  journey.state().secondaryAction?.run();
  expect(journey.state().busy).toBe(true);
  await settle();
  expect(journey.state().rows[0]?.status).toBe("codex 已就绪");
  expect(journey.state().primaryAction?.label).toBe("进入工厂");
  expect(fake.calls.probes.map((call) => call.runtime.entry)).toEqual(["claude", "codex"]);

  // A blocking state with multiple candidates keeps recheck as primary and switch in the guide.
  const blocked = fakeClient({
    discover: async () =>
      discovery({
        runtimes: [CLAUDE, CODEX],
        adaptations: [adaptation("claude", ["agentic"]), adaptation("codex", ["agentic"])],
      }),
    probeFor: async (runtime) => {
      throw { code: "PROBE_FAILED", message: `fixture ${runtime.entry}` };
    },
  });
  const blockedJourney = createAgentsHubEngine({ client: blocked.client }).create();
  blockedJourney.start();
  await settle();
  expect(blockedJourney.state().primaryAction?.label).toBe("重新检查");
  expect(blockedJourney.state().secondaryAction).toBeNull();
  expect(blockedJourney.state().guide?.action?.label).toBe("改用下一个 Harness");
  blockedJourney.state().guide?.action?.run();
  await settle();
  expect(blocked.calls.probes.map((call) => call.runtime.entry)).toEqual(["claude", "codex"]);
});

test("a lifecycle return rechecks blocking answers but never a running check, ready state or entered Hub", async () => {
  const blocking = fakeClient({ discover: async () => discovery() });
  const blockingJourney = createAgentsHubEngine({ client: blocking.client }).create();
  blockingJourney.start();
  await settle();
  expect(blockingJourney.state().title).toBe("未找到可用的外部 Harness");
  blockingJourney.setFocused(false);
  expect(blocking.calls.discovers()).toBe(1);
  blockingJourney.setFocused(true);
  expect(blockingJourney.state().busy).toBe(true);
  expect(blocking.calls.discovers()).toBe(2);
  blockingJourney.setFocused(true);
  expect(blocking.calls.discovers()).toBe(2);
  await settle();
  expect(blocking.calls.discovers()).toBe(2);
  expect(blockingJourney.state().title).toBe("未找到可用的外部 Harness");

  const ready = fakeClient({
    discover: async () =>
      discovery({ runtimes: [CLAUDE], adaptations: [adaptation("claude", ["agentic"])] }),
  });
  const readyJourney = createAgentsHubEngine({ client: ready.client }).create();
  readyJourney.start();
  await settle();
  expect(readyJourney.state().title).toBe("外部 Harness 已就绪");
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

test("a lifecycle return keeps the switched Harness when the answer is ready", async () => {
  const fake = fakeClient({
    discover: async () =>
      discovery({
        runtimes: [CLAUDE, CODEX],
        adaptations: [adaptation("claude", ["agentic"]), adaptation("codex", ["agentic"])],
      }),
  });
  const journey = createAgentsHubEngine({ client: fake.client }).create();
  journey.start();
  await settle();
  expect(journey.state().rows[0]?.status).toBe("claude 已就绪");

  journey.state().secondaryAction?.run();
  await settle();
  expect(journey.state().rows[0]?.status).toBe("codex 已就绪");
  journey.setFocused(false);
  journey.setFocused(true);
  await settle();
  expect(journey.state().rows[0]?.status).toBe("codex 已就绪");
  expect(fake.calls.probes.map((call) => call.runtime.entry)).toEqual(["claude", "codex"]);
});

test("a blocking lifecycle return rechecks the selected second Harness", async () => {
  const fake = fakeClient({
    discover: async () =>
      discovery({
        runtimes: [CLAUDE, CODEX],
        adaptations: [adaptation("claude", ["agentic"]), adaptation("codex", ["agentic"])],
      }),
    probeFor: async (runtime) => {
      if (runtime.entry === "codex") throw { code: "PROBE_FAILED", message: "fixture codex" };
      return {};
    },
  });
  const journey = createAgentsHubEngine({ client: fake.client }).create();
  journey.start();
  await settle();
  expect(journey.state().title).toBe("外部 Harness 已就绪");

  journey.state().secondaryAction?.run();
  await settle();
  expect(journey.state().title).toBe("外部 Harness 探测失败");
  expect(journey.state().guide?.steps[0]?.detail).toContain("codex");

  journey.setFocused(false);
  journey.setFocused(true);
  expect(journey.state().busy).toBe(true);
  await settle();
  expect(fake.calls.probes.map((call) => call.runtime.entry)).toEqual(["claude", "codex", "codex"]);
  expect(journey.state().guide?.steps[0]?.detail).toContain("codex");
  expect(journey.state().guide?.steps[0]?.detail).not.toContain("claude");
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

test("stop, reset and dispose invalidate pending checks and close the boundary once", async () => {
  // A stale close from a superseded check must not close the boundary under a newer one.
  let releases: (() => void)[] = [];
  const overlapping = fakeClient({
    discover: async () => {
      await new Promise<void>((resolve) => {
        releases.push(resolve);
      });
      return discovery();
    },
  });
  const overlapJourney = createAgentsHubEngine({ client: overlapping.client }).create();
  overlapJourney.start();
  overlapJourney.state().secondaryAction?.run();
  overlapJourney.state().primaryAction?.run();
  releases.forEach((release) => release());
  releases = [];
  await settle();
  expect(overlapJourney.state().title).toBe("未找到可用的外部 Harness");
  expect(overlapping.calls.closes()).toBe(1);
  const stopGate = holdGate();
  const stopping = fakeClient({
    discover: async () => {
      await stopGate.promise;
      return discovery({ runtimes: [CLAUDE], adaptations: [adaptation("claude", ["agentic"])] });
    },
  });
  const stoppedJourney = createAgentsHubEngine({ client: stopping.client }).create();
  stoppedJourney.start();
  expect(stoppedJourney.state().busy).toBe(true);
  stoppedJourney.state().secondaryAction?.run();
  expect(stoppedJourney.state().title).toBe("检查已停止");
  expect(stoppedJourney.state().rows[0]).toMatchObject({ state: "stopped", status: "已停止" });
  expect(stoppedJourney.state().primaryAction?.label).toBe("重新检查");
  stopGate.open();
  await settle();
  expect(stoppedJourney.state().title).toBe("检查已停止");
  expect(stopping.calls.closes()).toBe(1);

  const resetJourney = createAgentsHubEngine({ client: fakeClient({ discover: async () => discovery() }).client }).create();
  resetJourney.start();
  await settle();
  expect(resetJourney.state().title).toBe("未找到可用的外部 Harness");
  resetJourney.reset();
  expect(resetJourney.state().title).toBe("检查已停止");

  const disposeGate = holdGate();
  const disposing = fakeClient({
    discover: async () => {
      await disposeGate.promise;
      return discovery({ runtimes: [CLAUDE], adaptations: [adaptation("claude", ["agentic"])] });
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
  expect(disposedJourney.state().title).toBe("正在检查外部 Harness");
  expect(disposing.calls.closes()).toBe(1);
});

