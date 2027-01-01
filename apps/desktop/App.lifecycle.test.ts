import { expect, open, test, type App, type OpenOptions } from "nsh/test";
import type { AgentsHubDiscoveryView } from "./src/agents-hub-engine";
import type { FactorySceneIR, SceneEventIR } from "./src/components/scene-ir-contract";

// Reading whether the app quit is headless-only, so the process-lifecycle
// assertions live here rather than in App.test.tsx.
const DESKTOP = { platform: "macos" } as const;

test("closing the console during setup ends the app, its Pet included", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.waitUntil(() => app.shows("id:onboarding"), { timeout: 15000 });
  await app.window("console").pressClose();
  await app.wait(200);
  expect(app.quit()).toBe(true);
});

test("the probe's setup close follows the same quit decision as the app", async () => {
  const app = await open("./probes/onboarding/App.tsx", DESKTOP);
  await app.waitUntil(() => app.shows("id:onboarding"), { timeout: 15000 });
  await app.window("console").pressClose();
  await app.wait(200);
  expect(app.quit()).toBe(true);
});

test("after completion closing hides the Hub, and reopen restores it warmly", async () => {
  const app = await open("./probes/onboarding/App.tsx", DESKTOP);
  // Drive the real journey through its own actions to a completed Hub.
  await app.waitUntil(() => app.texts().includes("未找到可用的驱动引擎"), { timeout: 15000 });
  await app.press("id:probe-single-ready");
  await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 15000 });
  await app.press("id:onboarding-rescan");
  await app.waitUntil(() => app.accessibility("id:engine-row-claude")?.label === "Claude Code：已就绪", { timeout: 15000 });
  await app.press("id:engine-row-claude");
  await app.waitUntil(() => app.texts().includes("驱动引擎已就绪"), { timeout: 15000 });
  await app.press("id:onboarding-primary");
  await app.waitUntil(() => app.shows("id:hub-settings"), { timeout: 15000 });

  // The probe's close handler is the product's own decision: finished hides, Settings is
  // a warm destination, and reopening returns to where the person was.
  await app.press("id:hub-settings");
  await app.waitUntil(() => app.shows("id:appearance-settings"), { timeout: 15000 });
  await app.window("console").pressClose();
  await app.wait(200);
  expect(app.window("console").state()).toMatchObject({ visible: false });
  expect(app.quit()).toBe(false);
  await app.reopen();
  expect(app.window("console").state()).toMatchObject({ visible: true });
  expect(app.shows("id:appearance-settings")).toBe(true);
  await app.press("id:settings-back");
  await app.waitUntil(() => app.shows("id:hub-settings"), { timeout: 15000 });
  expect(app.texts()).toContain("设置已完成");
});

test("without the application capability quit is refused", async () => {
  const app = await open("./probes/no-application/App.tsx", DESKTOP);
  await app.press("id:quit");
  await app.wait(200);
  expect(app.quit()).toBe(false);
  expect(app.windowIds()).toEqual(["console"]);
});

// The clipboard answers these tests stand in for, and the reopen event they send, are the
// headless engine's: `--target macos` rejects `modules` and has no `reopen`, so they live here.

test("a confirmed clipboard write toggles the copy button in place once without a second banner", async () => {
  const app = await open("./probes/onboarding/App.tsx", {
    ...DESKTOP,
    modules: {
      nsh: {
        "Clipboard.writeText": () => Promise.resolve("written"),
      },
    },
  });
  await app.press("id:probe-command");
  await app.waitUntil(() => app.shows("id:guide-copy-1"), { timeout: 15000 });
  expect(app.accessibility("id:guide-copy-1")).toMatchObject({ label: "复制命令" });
  await app.press("id:guide-copy-1");
  await app.waitUntil(() => app.texts().includes("已复制"), { timeout: 10000 });
  expect(app.accessibility("id:guide-copy-1")).toMatchObject({ label: "复制命令" });
  expect(app.texts().filter((text) => text === "已复制")).toHaveLength(1);
  expect(app.shows("id:guide-copy-feedback-1")).toBe(false);
  expect(app.texts()).not.toContain("已复制上方命令。");
});

test("a refused clipboard write reports failure and writes nothing", async () => {
  const app = await open("./probes/onboarding/App.tsx", {
    ...DESKTOP,
    modules: {
      nsh: {
        "Clipboard.writeText": () => {
          throw new Error("ERR_ACCESS_DENIED");
        },
      },
    },
  });
  await app.press("id:probe-command");
  await app.waitUntil(() => app.shows("id:guide-copy-1"), { timeout: 15000 });
  const before = app.clipboard();
  await app.press("id:guide-copy-1");
  await app.waitUntil(() => app.texts().includes("复制失败，请手动选择"), { timeout: 10000 });
  expect(app.clipboard()).toBe(before);
  expect(app.texts()).not.toContain("已复制上方命令。");
});

test("the probe keeps a held scan live across a reopen and stops it once", async () => {
  const app = await open("./probes/onboarding/App.tsx", DESKTOP);
  await app.waitUntil(() => app.shows("id:onboarding"), { timeout: 15000 });
  await app.press("id:probe-none-installed");
  await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 10000 });
  await app.press("id:probe-hold");
  await app.press("id:onboarding-rescan");
  await app.waitUntil(() => app.texts().includes("正在扫描本机驱动引擎"), { timeout: 15000 });
  await app.reopen();
  expect(app.texts()).toContain("正在扫描本机驱动引擎");
  expect(app.texts().filter((text) => text === "停止检查")).toHaveLength(1);
  expect(app.texts()).not.toContain("检查已停止");
  await app.press("id:onboarding-stop");
  await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 15000 });
});

// Production App.tsx fixture seam: headless `nsh test` opens with a per-app temp
// `process.dataDir` in NSH 0.12.0, so fixtures require explicit opt-in via
// `appInfo().development && host.params["mstarAppFixtureMode"] === true`.
const PREFS_STORAGE_KEY = "/mstar-preference-store/preferences.json";
const APP_FIXTURE_STORAGE_KEY = "mstar.appFixture";
const APP_FIXTURE_UNSUB_KEY = "mstar.appFixture.sceneUnsubscribed";

interface AppFixtureInput {
  readonly discovery?: AgentsHubDiscoveryView;
  readonly probeErrors?: readonly string[];
  readonly failAfterFirstProbe?: readonly string[];
  readonly probeDelayMs?: number;
  readonly prefsDelayMs?: number;
  readonly failPreferenceWrites?: number;
  readonly selectModel?: { readonly provider?: string; readonly modelId: string };
  readonly scene?: {
    readonly snapshot: FactorySceneIR;
    readonly events: readonly { readonly delayMs: number; readonly event: SceneEventIR }[];
  };
}

const TWO_ENGINE_DISCOVERY: AgentsHubDiscoveryView = {
  runtimes: [
    { handle: "rt-claude", entry: "claude" },
    { handle: "rt-codex", entry: "codex" },
  ],
  notInstalled: [],
  untrusted: [],
  probeFailed: [],
  adaptations: [
    { entry: "claude", supportedProfiles: ["agentic"] },
    { entry: "codex", supportedProfiles: ["agentic"] },
  ],
};

const SINGLE_ENGINE_DISCOVERY: AgentsHubDiscoveryView = {
  runtimes: [{ handle: "rt-claude", entry: "claude" }],
  notInstalled: [],
  untrusted: [],
  probeFailed: [],
  adaptations: [{ entry: "claude", supportedProfiles: ["agentic"] }],
};

type OpenedApp = App;

function hermeticModules(realAgentsHubOpens: string[]): NonNullable<OpenOptions["modules"]> {
  const noRealHub = () => {
    realAgentsHubOpens.push("open");
    throw new Error("unexpected AgentsHub.open without fixture client");
  };
  const terminalsEmpty = () => JSON.stringify({ ok: true, value: { machines: [], terminals: [] } });
  const templatesEmpty = () => JSON.stringify({ ok: true, value: { templates: [] } });
  const workersEmpty = () => JSON.stringify({ ok: true, value: { workers: [] } });
  const refused = () => JSON.stringify({ ok: false, code: "IO_FAILED" });
  return {
    "agents-hub": { "AgentsHub.open": noRealHub },
    "factory-exec": {
      "FactoryExec.listAllHcTerminals": terminalsEmpty,
      "FactoryExec.listHerdrTemplates": templatesEmpty,
      "FactoryExec.getHcTerminalDetail": refused,
      "FactoryExec.listWorkers": workersEmpty,
      "FactoryExec.probeHcVersion": refused,
      "FactoryExec.startHcEvents": refused,
      "FactoryExec.drainHcEvents": refused,
      "FactoryExec.mstarStatusSnapshot": refused,
      "FactoryExec.mstarViewList": refused,
      "FactoryExec.mstarViewDecisions": refused,
      "FactoryExec.mstarViewServeStart": refused,
      "FactoryExec.mstarViewServeStop": refused,
    },
  };
}

function openFixtureApp(
  prefsRaw: string | null,
  fixture: AppFixtureInput,
  realAgentsHubOpens: string[],
  manualClock = false,
): Promise<OpenedApp> {
  return open("./App.tsx", {
    ...DESKTOP,
    host: { params: { mstarAppFixtureMode: true } },
    storage: {
      ...(prefsRaw !== null ? { [PREFS_STORAGE_KEY]: prefsRaw } : {}),
      [APP_FIXTURE_STORAGE_KEY]: JSON.stringify(fixture),
    },
    modules: hermeticModules(realAgentsHubOpens),
    ...(manualClock ? { clock: {} } : {}),
  });
}

function sceneSnapshotWith(runningActors: number): FactorySceneIR {
  return {
    schemaVersion: 1,
    generatedAtMs: 1,
    machines: [],
    factories: [],
    actors: [],
    decisions: [],
    memories: [],
    summary: {
      activeFactories: 0,
      runningActors,
      externalActors: 0,
      pendingDecisions: 0,
      takingOverActors: 0,
      blockedActors: 0,
      filteredNoiseCount: 0,
    },
  };
}

async function applyEngineThroughSwitcher(app: OpenedApp, entry: string): Promise<void> {
  await app.waitUntil(() => !app.shows("id:hub-connecting") && app.shows("id:foreman-console"), {
    timeout: 15000,
  });
  await app.press("id:rail-item-settings");
  if (!app.shows("id:settings-change-engine") && app.shows("id:detail-mode-toggle")) {
    await app.press("id:detail-mode-toggle");
  }
  await app.waitUntil(() => app.shows("id:settings-change-engine"), { timeout: 15000 });
  await app.press("id:settings-change-engine");
  await app.waitUntil(() => app.shows(`id:engine-switcher-row-${entry}`), { timeout: 15000 });
  await app.press(`id:engine-switcher-row-${entry}`);
  await app.waitUntil(() => app.enabled("id:engine-switcher-apply"), { timeout: 15000 });
  await app.press("id:engine-switcher-apply");
  await app.waitUntil(() => !app.shows("id:engine-switcher"), { timeout: 15000 });
}

test("saved preferences restore the production console instead of onboarding", async () => {
  const realAgentsHubOpens: string[] = [];
  const app = await openFixtureApp(
    JSON.stringify({ selectedEngineId: "claude" }),
    { discovery: TWO_ENGINE_DISCOVERY },
    realAgentsHubOpens,
  );
  await app.waitUntil(() => app.shows("id:foreman-console"), { timeout: 15000 });
  expect(app.shows("id:onboarding")).toBe(false);
  expect(realAgentsHubOpens).toEqual([]);
});

test("missing, corrupt JSON and corrupt-shape preferences open production onboarding", async () => {
  for (const prefsRaw of [null, "{broken-json", JSON.stringify({ selectedEngineId: "" })]) {
    const realAgentsHubOpens: string[] = [];
    const app = await openFixtureApp(prefsRaw, { discovery: TWO_ENGINE_DISCOVERY }, realAgentsHubOpens);
    await app.waitUntil(() => app.shows("id:onboarding"), { timeout: 15000 });
    expect(app.shows("id:foreman-console")).toBe(false);
    expect(realAgentsHubOpens).toEqual([]);
  }
});

test("a failed preference write keeps onboarding with a Chinese error and retries into the console", async () => {
  const realAgentsHubOpens: string[] = [];
  const app = await openFixtureApp(
    null,
    { discovery: SINGLE_ENGINE_DISCOVERY, failPreferenceWrites: 1 },
    realAgentsHubOpens,
  );
  await app.waitUntil(() => app.shows("id:onboarding"), { timeout: 15000 });
  await app.waitUntil(() => app.accessibility("id:engine-row-claude")?.label === "Claude Code：已就绪", { timeout: 15000 });
  expect(app.accessibility("id:engine-row-claude")).toMatchObject({ selected: false });
  expect(app.accessibility("id:onboarding-primary")).toMatchObject({ disabled: true });
  await app.press("id:engine-row-claude");
  await app.waitUntil(() => app.texts().includes("驱动引擎已就绪"), { timeout: 15000 });
  await app.press("id:onboarding-primary");
  await app.waitUntil(() => app.accessibility("id:onboarding-primary")?.label === "重试保存", { timeout: 15000 });
  expect(app.shows("id:onboarding")).toBe(true);
  expect(app.shows("id:foreman-console")).toBe(false);
  expect(app.shows("id:guide-action")).toBe(false);
  expect(app.shows("id:onboarding-persistence-error")).toBe(true);
  expect(app.texts("id:onboarding-persistence-error").join("\n")).toContain(
    "× 无法保存偏好设置：请检查磁盘空间与写入权限后重试。",
  );
  expect(app.texts("id:onboarding-selected")).toEqual(["Claude Code"]);
  expect(app.texts("id:onboarding-selected-protocol")).toEqual(["原生 SDK"]);
  expect(app.texts("id:onboarding-detail-hint").join("\n")).toContain("已保留本次选择");
  expect(app.shows("id:onboarding-guide")).toBe(false);
  expect(app.shows("id:guide-step-0")).toBe(false);
  expect(app.accessibility("id:onboarding-primary")).toMatchObject({ label: "重试保存", disabled: false });
  expect(app.storage()[PREFS_STORAGE_KEY]).toBeUndefined();

  await app.press("id:onboarding-primary");
  await app.waitUntil(() => app.shows("id:foreman-console"), { timeout: 15000 });
  expect(JSON.parse(app.storage()[PREFS_STORAGE_KEY] ?? "null")).toEqual({
    selectedEngineId: "claude",
  });
});

test("onSelectModel awaits savePreferences, persists the model with syncHcLabels and the selected engine", async () => {
  const realAgentsHubOpens: string[] = [];
  const app = await openFixtureApp(
    JSON.stringify({
      selectedEngineId: "claude",
      syncHcLabels: false,
      model: { provider: "openai", modelId: "gpt-old-model" },
    }),
    {
      discovery: SINGLE_ENGINE_DISCOVERY,
      selectModel: { provider: "openai", modelId: "gpt-5.2-mini" },
    },
    realAgentsHubOpens,
  );
  await app.waitUntil(() => app.shows("id:foreman-console"), { timeout: 15000 });
  await app.waitUntil(
    () => app.storage()[PREFS_STORAGE_KEY]?.includes("gpt-5.2-mini") === true,
    { timeout: 15000 },
  );
  expect(JSON.parse(app.storage()[PREFS_STORAGE_KEY] ?? "null")).toEqual({
    selectedEngineId: "claude",
    syncHcLabels: false,
    model: { provider: "openai", modelId: "gpt-5.2-mini" },
  });
  await app.press("id:rail-item-settings");
  if (!app.shows("id:settings-model-summary") && app.shows("id:detail-mode-toggle")) {
    await app.press("id:detail-mode-toggle");
  }
  await app.waitUntil(() => app.shows("id:settings-model-summary"), { timeout: 15000 });
  expect(app.texts("id:settings-model-summary").join("\n")).toContain("Claude Code · gpt-5.2-mini");
  expect(app.shows("id:preference-error")).toBe(false);
});

test("a failed onSelectModel write keeps the console and old model with a Chinese error and retries", async () => {
  const realAgentsHubOpens: string[] = [];
  const app = await openFixtureApp(
    JSON.stringify({
      selectedEngineId: "claude",
      syncHcLabels: false,
      model: { provider: "openai", modelId: "gpt-old-model" },
    }),
    {
      discovery: SINGLE_ENGINE_DISCOVERY,
      failPreferenceWrites: 1,
      selectModel: { provider: "openai", modelId: "gpt-5.2-mini" },
    },
    realAgentsHubOpens,
  );
  await app.waitUntil(() => app.shows("id:foreman-console"), { timeout: 15000 });
  await app.waitUntil(() => app.shows("id:preference-error"), { timeout: 15000 });
  expect(app.texts("id:preference-error").join("")).toContain("无法保存模型设置");
  expect(app.shows("id:foreman-console")).toBe(true);
  expect(app.shows("id:onboarding")).toBe(false);
  expect(JSON.parse(app.storage()[PREFS_STORAGE_KEY] ?? "null")).toEqual({
    selectedEngineId: "claude",
    syncHcLabels: false,
    model: { provider: "openai", modelId: "gpt-old-model" },
  });

  await app.press("id:preference-retry");
  await app.waitUntil(
    () => app.storage()[PREFS_STORAGE_KEY]?.includes("gpt-5.2-mini") === true,
    { timeout: 15000 },
  );
  expect(JSON.parse(app.storage()[PREFS_STORAGE_KEY] ?? "null")).toEqual({
    selectedEngineId: "claude",
    syncHcLabels: false,
    model: { provider: "openai", modelId: "gpt-5.2-mini" },
  });
  await app.waitUntil(() => !app.shows("id:preference-error"), { timeout: 15000 });
});

test("a preference error can be dismissed and sits clear of the primary actions", async () => {
  const realAgentsHubOpens: string[] = [];
  const app = await openFixtureApp(
    JSON.stringify({
      selectedEngineId: "claude",
      syncHcLabels: false,
      model: { provider: "openai", modelId: "gpt-old-model" },
    }),
    {
      discovery: SINGLE_ENGINE_DISCOVERY,
      failPreferenceWrites: 1,
      selectModel: { provider: "openai", modelId: "gpt-5.2-mini" },
    },
    realAgentsHubOpens,
  );
  await app.waitUntil(() => app.shows("id:preference-error"), { timeout: 15000 });
  const error = app.layout("id:preference-error");
  expect(error).not.toBeNull();
  expect(error!.y).toBeLessThan(80);
  await app.press("id:preference-error-close");
  await app.waitUntil(() => !app.shows("id:preference-error"), { timeout: 15000 });
  expect(app.shows("id:foreman-console")).toBe(true);
  expect(JSON.parse(app.storage()[PREFS_STORAGE_KEY] ?? "null")).toEqual({
    selectedEngineId: "claude",
    syncHcLabels: false,
    model: { provider: "openai", modelId: "gpt-old-model" },
  });
});

test("empty-engine preferences with syncHcLabels start onboarding and keep syncHcLabels after setup", async () => {
  const realAgentsHubOpens: string[] = [];
  const app = await openFixtureApp(
    JSON.stringify({ selectedEngineId: "", syncHcLabels: false }),
    { discovery: SINGLE_ENGINE_DISCOVERY },
    realAgentsHubOpens,
  );
  await app.waitUntil(() => app.shows("id:onboarding"), { timeout: 15000 });
  await app.waitUntil(() => app.accessibility("id:engine-row-claude")?.label === "Claude Code：已就绪", { timeout: 15000 });
  expect(app.accessibility("id:engine-row-claude")).toMatchObject({ selected: false });
  await app.press("id:engine-row-claude");
  await app.waitUntil(() => app.texts().includes("驱动引擎已就绪"), { timeout: 15000 });
  expect(app.shows("id:foreman-console")).toBe(false);
  await app.press("id:onboarding-primary");
  await app.waitUntil(() => app.shows("id:foreman-console"), { timeout: 15000 });
  expect(JSON.parse(app.storage()[PREFS_STORAGE_KEY] ?? "null")).toEqual({
    selectedEngineId: "claude",
    syncHcLabels: false,
  });
});

test("applying an engine from the switcher preserves syncHcLabels and drops the stored model", async () => {
  const realAgentsHubOpens: string[] = [];
  const app = await openFixtureApp(
    JSON.stringify({
      selectedEngineId: "claude",
      syncHcLabels: false,
      model: { provider: "openai", modelId: "gpt-old-model" },
    }),
    { discovery: TWO_ENGINE_DISCOVERY },
    realAgentsHubOpens,
  );
  await applyEngineThroughSwitcher(app, "codex");
  expect(JSON.parse(app.storage()[PREFS_STORAGE_KEY] ?? "null")).toEqual({
    selectedEngineId: "codex",
    syncHcLabels: false,
  });
});

test("a failed switcher write keeps the switcher open with a Chinese error and retries", async () => {
  const realAgentsHubOpens: string[] = [];
  const app = await openFixtureApp(
    JSON.stringify({ selectedEngineId: "claude", syncHcLabels: false }),
    { discovery: TWO_ENGINE_DISCOVERY, failPreferenceWrites: 1 },
    realAgentsHubOpens,
  );
  await app.waitUntil(() => !app.shows("id:hub-connecting") && app.shows("id:foreman-console"), {
    timeout: 15000,
  });
  await app.press("id:rail-item-settings");
  if (!app.shows("id:settings-change-engine") && app.shows("id:detail-mode-toggle")) {
    await app.press("id:detail-mode-toggle");
  }
  await app.waitUntil(() => app.shows("id:settings-change-engine"), { timeout: 15000 });
  await app.press("id:settings-change-engine");
  await app.waitUntil(() => app.shows("id:engine-switcher-row-codex"), { timeout: 15000 });
  await app.press("id:engine-switcher-row-codex");
  await app.waitUntil(() => app.enabled("id:engine-switcher-apply"), { timeout: 15000 });
  await app.press("id:engine-switcher-apply");
  await app.waitUntil(() => app.shows("id:preference-error"), { timeout: 15000 });
  expect(app.shows("id:engine-switcher")).toBe(true);
  expect(app.texts("id:preference-error").join("")).toContain("无法保存驱动引擎设置");
  const error = app.layout("id:preference-error");
  const apply = app.layout("id:engine-switcher-apply");
  expect(error).not.toBeNull();
  expect(apply).not.toBeNull();
  expect(error!.y + error!.height <= apply!.y).toBe(true);
  expect(JSON.parse(app.storage()[PREFS_STORAGE_KEY] ?? "null")).toEqual({
    selectedEngineId: "claude",
    syncHcLabels: false,
  });

  await app.press("id:preference-retry");
  await app.waitUntil(() => !app.shows("id:engine-switcher"), { timeout: 15000 });
  expect(JSON.parse(app.storage()[PREFS_STORAGE_KEY] ?? "null")).toEqual({
    selectedEngineId: "codex",
    syncHcLabels: false,
  });
});

test("applying an engine from the switcher clears the old alert immediately and drops the stored model", async () => {
  const realAgentsHubOpens: string[] = [];
  const app = await openFixtureApp(
    JSON.stringify({
      selectedEngineId: "claude",
      model: { provider: "openai", modelId: "gpt-old-model" },
    }),
    { discovery: TWO_ENGINE_DISCOVERY, probeErrors: ["claude"], probeDelayMs: 250 },
    realAgentsHubOpens,
  );
  await app.waitUntil(() => app.shows("id:engine-alert"), { timeout: 15000 });
  if (
    !app.texts().some((text) => text.includes("Claude Code") && text.includes("探测失败")) &&
    app.shows("id:detail-mode-toggle")
  ) {
    await app.press("id:detail-mode-toggle");
  }
  await app.waitUntil(
    () => app.texts().some((text) => text.includes("Claude Code") && text.includes("探测失败")),
    { timeout: 5000 },
  );

  await applyEngineThroughSwitcher(app, "codex");
  // The new monitor probe is still in flight, so a lingering alert here would be the stale one.
  expect(app.shows("id:engine-alert")).toBe(false);
  await app.wait(450);
  expect(app.shows("id:engine-alert")).toBe(false);
  const stored = JSON.parse(app.storage()[PREFS_STORAGE_KEY] ?? "null") as unknown;
  expect(stored).toEqual({ selectedEngineId: "codex" });
  expect(realAgentsHubOpens).toEqual([]);
});

test("a failing new engine shows its own alert after apply without lingering old engine copy", async () => {
  const realAgentsHubOpens: string[] = [];
  const app = await openFixtureApp(
    JSON.stringify({ selectedEngineId: "codex" }),
    {
      discovery: TWO_ENGINE_DISCOVERY,
      probeErrors: ["codex"],
      failAfterFirstProbe: ["claude"],
      probeDelayMs: 800,
    },
    realAgentsHubOpens,
  );
  await app.waitUntil(() => app.shows("id:engine-alert"), { timeout: 15000 });
  if (app.shows("id:detail-mode-toggle")) await app.press("id:detail-mode-toggle");
  await app.waitUntil(
    () => app.texts().some((text) => text.includes("Codex") && text.includes("探测失败")),
    { timeout: 10000 },
  );

  await applyEngineThroughSwitcher(app, "claude");
  expect(app.shows("id:engine-alert")).toBe(false);
  await app.waitUntil(() => app.shows("id:engine-alert"), { timeout: 10000 });
  await app.press("id:rail-item-canvas");
  await app.waitUntil(() => app.shows("id:v3-topbar"), { timeout: 10000 });
  if (!app.texts("id:engine-alert").join("").includes("Claude Code") && app.shows("id:detail-mode-toggle")) {
    await app.press("id:detail-mode-toggle");
  }
  await app.waitUntil(
    () => app.texts("id:engine-alert").join("").includes("Claude Code"),
    { timeout: 10000 },
  );
  const alertTexts = app.texts("id:engine-alert").join("\n");
  expect(alertTexts).toContain("Claude Code");
  expect(alertTexts).not.toContain("Codex");
  expect(JSON.parse(app.storage()[PREFS_STORAGE_KEY] ?? "null")).toEqual({
    selectedEngineId: "claude",
  });
  expect(realAgentsHubOpens).toEqual([]);
});

test("PetCue snapshot and scene events drive PetDock cue and cleanup unsubscribes the old hub", async () => {
  const realAgentsHubOpens: string[] = [];
  const app = await openFixtureApp(
    JSON.stringify({ selectedEngineId: "claude" }),
    {
      discovery: TWO_ENGINE_DISCOVERY,
      scene: {
        snapshot: sceneSnapshotWith(1),
        events: [
          { delayMs: 300, event: { id: "ev-ready", kind: "deliverable_ready", occurredAtMs: 1 } },
          { delayMs: 600, event: { id: "ev-work", kind: "actor_started", occurredAtMs: 2 } },
          { delayMs: 60000, event: { id: "ev-late", kind: "actor_started", occurredAtMs: 3 } },
        ],
      },
    },
    realAgentsHubOpens,
    true,
  );
  const clock = app.clock;
  expect(clock).not.toBeNull();
  if (clock === null) return;

  // Initial getSceneSnapshot maps runningActors > 0 to working, turning on the working
  // badge even while watchPetActivity stays idle (no count badge).
  await clock.runFor(150);
  expect(app.shows("id:pet-working-badge")).toBe(true);
  expect(app.shows("id:pet-badge")).toBe(false);

  // First scene event changes working -> deliverable_ready, hiding the working badge.
  await clock.runFor(400);
  expect(app.shows("id:pet-working-badge")).toBe(false);

  // Second scene event changes deliverable_ready -> working again.
  await clock.runFor(250);
  expect(app.shows("id:pet-working-badge")).toBe(true);

  // Applying a new engine swaps the held hub: cleanup must unsubscribe the fixture hub
  // and cancel its still-pending 60 s event.
  await applyEngineThroughSwitcher(app, "codex");
  await app.waitUntil(() => app.storage()[APP_FIXTURE_UNSUB_KEY] === "yes", { timeout: 15000 });
  await clock.fastForward(90000);
  expect(app.shows("id:pet-working-badge")).toBe(false);
  expect(app.shows("id:pet-worker")).toBe(true);
  expect(realAgentsHubOpens).toEqual([]);
});

test("Storage fixture keys are ignored without explicit development host opt-in", async () => {
  const realAgentsHubOpens: string[] = [];
  const app = await open("./App.tsx", {
    ...DESKTOP,
    storage: {
      [PREFS_STORAGE_KEY]: JSON.stringify({ selectedEngineId: "claude" }),
      [APP_FIXTURE_STORAGE_KEY]: JSON.stringify({ discovery: TWO_ENGINE_DISCOVERY }),
    },
    modules: hermeticModules(realAgentsHubOpens),
  });
  await app.waitUntil(() => app.shows("id:onboarding"), { timeout: 15000 });
  expect(app.shows("id:foreman-console")).toBe(false);
  expect(realAgentsHubOpens.length).toBeGreaterThan(0);
});
