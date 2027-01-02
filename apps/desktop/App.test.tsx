import type { Bounds } from "nsh";
import { expect, open, test } from "nsh/test";
import type { WindowState } from "nsh/test";
import { createBus } from "../../packages/hub/src/bus.ts";
import type { Factory } from "../../packages/node/src/domain/factory.ts";
import type { PetActivity } from "./src/components/PetDock";
import { watchPetActivity } from "./src/console-state";
import { CONSOLE_CONTENT, MIN_CONTENT, ONBOARDING_CONTENT, fitRequest } from "./src/onboarding-window";

// A desktop app headless, so the same lifecycle assertions hold on `nsh test`
// and on `nsh test App.test.tsx --target macos`. The stand-ins and steps that
// only the headless engine has (`modules`, `reopen`, reading whether the app
// quit) live in App.lifecycle.test.ts, which CI runs headless.
const DESKTOP = { platform: "macos" } as const;
const PREFS_STORAGE_KEY = "/mstar-preference-store/preferences.json";
const APP_FIXTURE_STORAGE_KEY = "mstar.appFixture";
const SINGLE_ENGINE_DISCOVERY = {
  runtimes: [{ handle: "rt-claude", entry: "claude" }],
  notInstalled: [],
  untrusted: [],
  probeFailed: [],
  adaptations: [{ entry: "claude", supportedProfiles: ["agentic"] }],
};
const CONSOLE_FIXTURE_OPTIONS = {
  platform: "macos" as const,
  host: { params: { mstarAppFixtureMode: true } },
  storage: {
    [PREFS_STORAGE_KEY]: JSON.stringify({ selectedEngineId: "claude" }),
    [APP_FIXTURE_STORAGE_KEY]: JSON.stringify({ discovery: SINGLE_ENGINE_DISCOVERY }),
  },
};

/** The guided journey's own titles: whichever one the real probe answers, setup has started. */
const SETUP_TITLES = [
  "准备选择驱动引擎",
  "正在扫描本机驱动引擎",
  "选择驱动引擎",
  "驱动引擎已就绪",
  "未找到可用的驱动引擎",
  "宿主认证不可用",
  "驱动引擎探测失败",
  "检查已停止",
] as const;

const FORBIDDEN_COPY = ["Agents Hub", "大脑", "Foreman 脑", "DSH", "Node.js"] as const;

function expectCleanCopy(texts: readonly string[]) {
  const joined = texts.join("\n");
  for (const word of FORBIDDEN_COPY) expect(joined).not.toContain(word);
}

const started = (app: { texts(): string[] }) =>
  app.texts().some((text) => (SETUP_TITLES as readonly string[]).includes(text));

const chromeOf = (state: WindowState) => ({
  width: Math.max(0, state.bounds.size.width - state.contentBounds.size.width),
  height: Math.max(0, state.bounds.size.height - state.contentBounds.size.height),
});

function isExpectedConsoleSize(state: WindowState, area?: Bounds | null): boolean {
  const content = state.contentBounds.size;
  if (area) {
    if (content.width === ONBOARDING_CONTENT.width && content.height === ONBOARDING_CONTENT.height) return false;
    const chrome = chromeOf(state);
    const expectedWidth = Math.min(CONSOLE_CONTENT.width, Math.max(MIN_CONTENT.width, Math.floor(area.size.width - chrome.width)));
    const expectedHeight = Math.min(CONSOLE_CONTENT.height, Math.max(MIN_CONTENT.height, Math.floor(area.size.height - chrome.height)));
    return content.width === expectedWidth && content.height === expectedHeight;
  }
  if (content.width === CONSOLE_CONTENT.width && content.height === CONSOLE_CONTENT.height) return true;
  if (content.width < MIN_CONTENT.width || content.width > CONSOLE_CONTENT.width) return false;
  if (content.height < MIN_CONTENT.height || content.height > CONSOLE_CONTENT.height) return false;
  // Exclude the unexpanded onboarding size; a tiny display clamping to 800x560 is indistinguishable (macos-15 virtual screen is wider than 800).
  if (content.width === ONBOARDING_CONTENT.width && content.height === ONBOARDING_CONTENT.height) return false;
  const chrome = chromeOf(state);
  const request = fitRequest({
    phase: "console",
    bounds: state.bounds,
    contentBounds: state.contentBounds,
    area: { origin: { x: 0, y: 0 }, size: { width: content.width + chrome.width, height: content.height + chrome.height } },
    animated: false,
    target: null,
  });
  return request === null || (request.size.width === state.bounds.size.width && request.size.height === state.bounds.size.height);
}

test("the App Pet aggregate reports 运行中 for a live worker, clears after foreman.worker and ignores foreman.frame", async () => {
  const bus = createBus();
  const factory = {
    id: "factory-1",
    name: "Alpha",
    charterPath: null,
    runState: "running",
  } as unknown as Factory;
  let liveWorkers = [
    { address: "t1", state: "working", labels: { factory_id: "factory-1" } },
  ];
  let listCalls = 0;
  const hub = {
    bus,
    listAlarms: () => [],
    turnActive: () => false,
    listFactories: () => [factory],
    listWorkers: async () => {
      listCalls += 1;
      return { ok: true as const, value: { workers: liveWorkers } };
    },
  };
  const seen: { activity: PetActivity | null } = { activity: null };
  const stop = watchPetActivity(hub, (next) => {
    seen.activity = next;
  });
  try {
    for (let step = 0; step < 100 && seen.activity?.label !== "运行中"; step += 1) await Promise.resolve();
    expect(seen.activity).toMatchObject({ mode: "working", label: "运行中", activeWorkers: 1 });
    expect(listCalls).toBe(1);

    const beforeFrame = listCalls;
    bus.emit({ type: "foreman.frame", factoryId: "factory-1", frame: { kind: "text", text: "stream" } });
    await Promise.resolve();
    expect(listCalls).toBe(beforeFrame);

    liveWorkers = [];
    bus.emit({
      type: "foreman.worker",
      factoryId: "factory-1",
      worker: { address: "t1", state: "finished", labels: { factory_id: "factory-1" } },
    });
    for (let step = 0; step < 100 && seen.activity?.label !== "待命"; step += 1) await Promise.resolve();
    expect(seen.activity).toMatchObject({ mode: "idle", label: "待命", activeWorkers: 0 });
    expect(listCalls).toBe(beforeFrame + 1);
  } finally {
    stop();
  }
});

test("the console opens on the guided setup and starts its own check", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.waitUntil(() => started(app), { timeout: 15000 });
  await app.waitUntil(() => app.window("console").state()?.contentBounds.size.width === 800, {
    timeout: 5000,
  });
  expect(app.window("console").state()?.contentBounds.size).toEqual({ width: 800, height: 560 });
  const texts = app.texts();
  expect(texts).toContain("选择驱动引擎");
  expect(texts).toContain("就绪");
  expect(texts).not.toContain("环境");
  expect(texts).not.toContain("账号");
  expect(texts).not.toContain("外部 Harness");
  expectCleanCopy(texts);
  expect(texts).not.toContain("检查已有环境");
  expect(texts).not.toContain("连接你的 Foreman");
  expect(app.shows("id:onboarding-hint")).toBe(false);
  expect(app.shows("id:onboarding-disclosure")).toBe(false);
  expect(app.shows("id:engine-trigger")).toBe(false);
  expect(app.shows("id:engine-bar")).toBe(false);
  expect(app.shows("id:appearance-settings")).toBe(false);
  expect(app.shows("id:updates")).toBe(false);
  expect(app.shows("id:hub-settings")).toBe(false);
  expect(app.shows("id:foreman-console")).toBe(false);
  expect(app.shows("id:model-capsule")).toBe(false);
  expect(app.shows("id:engine-switcher")).toBe(false);
  expect(app.shows("id:engine-alert")).toBe(false);
});

test("Variant A probe shows curated six plus the 26 list, auto-probes the first engine, recovers inline and switches", async () => {
  const app = await open("./probes/onboarding/App.tsx", DESKTOP);
  await app.waitUntil(() => app.texts().includes("未找到可用的驱动引擎"), { timeout: 15000 });
  const emptyTexts = app.texts();
  expect(emptyTexts).toContain("Claude Code");
  expect(emptyTexts).toContain("Codex");
  expect(emptyTexts).toContain("DeepSeek Harness");
  expect(emptyTexts).toContain("OpenCode");
  expect(emptyTexts).toContain("Kimi Code");
  expect(emptyTexts).toContain("Cursor Agent");
  expectCleanCopy(emptyTexts);
  expect(emptyTexts).toContain("原生 SDK");
  expect(emptyTexts).toContain("ACP");
  expect(emptyTexts).toContain("○ 未安装");
  expect(app.shows("id:curated-list")).toBe(true);
  expect(app.shows("id:catalog-list")).toBe(false);

  await app.press("id:catalog-toggle");
  await app.waitUntil(() => app.shows("id:catalog-list"), { timeout: 10000 });
  expect(app.accessibility("id:catalog-item-claude")).toMatchObject({ label: "Claude Code，原生 SDK" });
  expect(app.accessibility("id:catalog-item-codex")).toMatchObject({ label: "Codex，原生 SDK" });
  expect(app.accessibility("id:catalog-item-pi")).toMatchObject({ label: "Pi，RPC" });
  expect(app.accessibility("id:catalog-item-dsh")).toMatchObject({
    label: "DeepSeek Harness，原生 SDK / ACP",
  });
  expect(app.shows("id:catalog-item-prime-agent")).toBe(true);
  expect(app.texts()).toContain("收起列表");
  expect(app.texts()).not.toContain("查看全部 26 个支持列表");
  await app.press("id:catalog-toggle");
  await app.waitUntil(() => !app.shows("id:catalog-list"), { timeout: 10000 });
  expect(app.texts()).toContain("查看全部 26 个支持列表");
  expect(app.texts()).not.toContain("收起列表");

  expect(app.accessibility("id:onboarding-primary")).toMatchObject({ disabled: true });
  expect(app.shows("id:onboarding")).toBe(true);
  expect(app.shows("id:hub-settings")).toBe(false);

  await app.press("id:probe-multi-mixed");
  await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 10000 });
  await app.press("id:onboarding-rescan");
  await app.waitUntil(
    () =>
      app.accessibility("id:engine-row-claude")?.label === "Claude Code：已就绪" &&
      app.accessibility("id:engine-row-codex")?.label === "Codex：需登录",
    { timeout: 15000 },
  );
  expect(app.texts()).toContain("本机已发现 4 个驱动引擎");
  expect(app.texts()).toContain("选择一项查看检查结果，就绪后即可进入工厂。");
  expect(app.accessibility("id:onboarding-step-0")).toMatchObject({ selected: true });
  expect(app.accessibility("id:engine-row-claude")).toMatchObject({ role: "option", selected: false });
  expect(app.accessibility("id:onboarding-primary")).toMatchObject({ disabled: true });
  const codexCard = app.layout("id:engine-row-codex");
  const catalogToggle = app.layout("id:catalog-toggle");
  expect(codexCard).not.toBeNull();
  expect(catalogToggle).not.toBeNull();
  expect(catalogToggle!.y).toBe(codexCard!.y);
  expect(catalogToggle!.x).toBeGreaterThan(codexCard!.x);
  expect(Math.abs(catalogToggle!.width - codexCard!.width)).toBeLessThan(1);

  await app.press("id:engine-row-claude");
  await app.waitUntil(() => app.texts().includes("驱动引擎已就绪"), { timeout: 15000 });
  expect(app.accessibility("id:onboarding-step-0")).toMatchObject({ selected: false });
  expect(app.accessibility("id:onboarding-step-1")).toMatchObject({ selected: true });
  expect(app.accessibility("id:engine-row-claude")).toMatchObject({
    role: "option",
    selected: true,
    label: "Claude Code：已就绪",
  });
  expect(app.accessibility("id:onboarding-primary")).toMatchObject({ disabled: false });
  expect(app.accessibility("id:engine-row-codex")).toMatchObject({
    selected: false,
    label: "Codex：需登录",
  });
  expect(app.accessibility("id:engine-row-dsh")).toMatchObject({
    selected: false,
    label: "DeepSeek Harness：已就绪",
  });

  await app.press("id:engine-row-codex");
  await app.waitUntil(() => app.texts().includes("Codex 尚未完成登录授权"), { timeout: 15000 });
  const recovery = app.texts().join("\n");
  expect(recovery).toContain("Codex");
  expect(recovery).toContain("重新检查 Codex");
  expect(recovery).toContain("需登录");
  expect(recovery).toContain("codex login");
  expect(recovery).toContain("右侧其他驱动引擎");
  expect(app.shows("id:guide-copy-0")).toBe(true);
  expectCleanCopy(app.texts());
  expect(app.accessibility("id:onboarding-primary")).toMatchObject({ disabled: true });
  expect(app.shows("id:onboarding")).toBe(true);

  await app.press("id:engine-row-dsh");
  await app.waitUntil(() => app.texts().includes("驱动引擎已就绪"), { timeout: 15000 });
  expect(app.accessibility("id:engine-row-dsh")).toMatchObject({
    selected: true,
    label: "DeepSeek Harness：已就绪",
  });
  expect(app.shows("id:onboarding-guide")).toBe(false);

  await app.press("id:onboarding-primary");
  await app.waitUntil(() => app.shows("id:hub-settings"), { timeout: 15000 });
  expect(app.texts()).toContain("DeepSeek Harness");
  expect(app.texts()).toContain("更换驱动引擎");
  expect(app.shows("id:hub-change-engine")).toBe(true);

  await app.press("id:hub-settings");
  await app.waitUntil(() => app.shows("id:appearance-settings"), { timeout: 15000 });
  expect(app.texts()).toContain("DeepSeek Harness");
  expect(app.shows("id:settings-change-engine")).toBe(true);

  await app.press("id:settings-change-engine");
  await app.waitUntil(() => app.shows("id:onboarding"), { timeout: 15000 });
  await app.waitUntil(
    () => app.accessibility("id:engine-row-dsh")?.label === "DeepSeek Harness：已就绪",
    { timeout: 15000 },
  );
  expect(app.accessibility("id:engine-row-claude")).toMatchObject({ selected: false });
  expect(app.accessibility("id:onboarding-primary")).toMatchObject({ disabled: true });
  expect(app.shows("id:hub-settings")).toBe(false);
});

test("Variant A probe renders untrusted, probe-failed and auth-unavailable recovery with other engines clickable", async () => {
  const app = await open("./probes/onboarding/App.tsx", DESKTOP);
  await app.waitUntil(() => app.texts().includes("未找到可用的驱动引擎"), { timeout: 15000 });

  await app.press("id:probe-untrusted-and-probe-failed");
  await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 10000 });
  await app.press("id:onboarding-rescan");
  await app.waitUntil(() => app.accessibility("id:engine-row-kimi")?.label === "Kimi Code：未通过信任", {
    timeout: 15000,
  });
  expect(app.accessibility("id:engine-row-kimi")).toMatchObject({ selected: false });
  expect(app.accessibility("id:onboarding-primary")).toMatchObject({ disabled: true });
  await app.press("id:engine-row-kimi");
  await app.waitUntil(() => app.texts().join("\n").includes("Kimi Code 未通过本机信任检查"), {
    timeout: 15000,
  });
  expect(app.accessibility("id:engine-row-kimi")).toMatchObject({
    selected: true,
    label: "Kimi Code：未通过信任",
  });
  expect(app.accessibility("id:engine-row-dsh")).toMatchObject({
    selected: false,
    label: "DeepSeek Harness：探测失败",
  });
  expect(app.texts().join("\n")).toContain("重新检查 Kimi Code");
  expectCleanCopy(app.texts());

  await app.press("id:engine-row-dsh");
  await app.waitUntil(() => app.texts().join("\n").includes("DeepSeek Harness 探测失败"), {
    timeout: 10000,
  });
  expect(app.accessibility("id:engine-row-dsh")).toMatchObject({ selected: true });
  expect(app.accessibility("id:engine-row-kimi")).toMatchObject({ selected: false });
  expect(app.texts().join("\n")).toContain("重新检查 DeepSeek Harness");

  await app.press("id:probe-auth-unavailable");
  await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 10000 });
  await app.press("id:onboarding-rescan");
  await app.waitUntil(() => app.accessibility("id:engine-row-codex")?.label === "Codex：需登录", { timeout: 15000 });
  expect(app.accessibility("id:engine-row-codex")).toMatchObject({ selected: false });
  expect(app.accessibility("id:onboarding-primary")).toMatchObject({ disabled: true });
  await app.press("id:engine-row-codex");
  await app.waitUntil(() => app.texts().includes("Codex 尚未完成登录授权"), { timeout: 15000 });
  expect(app.accessibility("id:engine-row-codex")).toMatchObject({
    selected: true,
    label: "Codex：需登录",
  });
  expect(app.texts()).toContain("重新检查 Codex");
  expect(app.texts().join("\n")).not.toContain("credential");
});

test("a probe write failure stays on onboarding with a Chinese error and retries into the Hub", async () => {
  const app = await open("./probes/onboarding/App.tsx", DESKTOP);
  await app.waitUntil(() => app.texts().includes("未找到可用的驱动引擎"), { timeout: 15000 });
  await app.press("id:probe-write-failure");
  await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 10000 });
  await app.press("id:onboarding-rescan");
  await app.waitUntil(() => app.accessibility("id:engine-row-claude")?.label === "Claude Code：已就绪", { timeout: 15000 });
  await app.press("id:engine-row-claude");
  await app.waitUntil(() => app.texts().includes("驱动引擎已就绪"), { timeout: 15000 });
  await app.press("id:onboarding-primary");
  await app.waitUntil(() => app.accessibility("id:onboarding-primary")?.label === "重试保存", { timeout: 15000 });
  expect(app.shows("id:onboarding")).toBe(true);
  expect(app.shows("id:hub-settings")).toBe(false);
  expect(app.shows("id:guide-action")).toBe(false);
  expect(app.shows("id:onboarding-guide")).toBe(false);
  expect(app.shows("id:guide-step-0")).toBe(false);
  expect(app.shows("id:guide-step-1")).toBe(false);
  expect(app.shows("id:onboarding-persistence-error")).toBe(true);
  expect(app.texts("id:onboarding-persistence-error").join("\n")).toContain(
    "× 无法保存偏好设置：请检查磁盘空间与写入权限后重试。",
  );
  expect(app.texts("id:onboarding-selected")).toEqual(["Claude Code"]);
  expect(app.texts("id:onboarding-selected-protocol")).toEqual(["原生 SDK"]);
  expect(app.texts("id:onboarding-detail-hint").join("\n")).toContain("已保留本次选择");
  expect(app.accessibility("id:onboarding-primary")).toMatchObject({ label: "重试保存", disabled: false });
  expect(app.shows("id:onboarding-persistence-hint")).toBe(false);
  const left = app.layout("id:onboarding-left");
  const primary = app.layout("id:onboarding-primary");
  const error = app.layout("id:onboarding-persistence-error");
  expect(left).not.toBeNull();
  expect(primary).not.toBeNull();
  expect(error).not.toBeNull();
  expect(primary!.width).toBeGreaterThanOrEqual(left!.width - 40);
  expect(error!.y + error!.height <= primary!.y).toBe(true);
  await app.press("id:onboarding-primary");
  await app.waitUntil(() => app.shows("id:hub-settings"), { timeout: 15000 });
});

test("saved preferences open the real console window at 1360x860", async () => {
  const app = await open("./App.tsx", {
    ...DESKTOP,
    host: { params: { mstarAppFixtureMode: true } },
    storage: {
      [PREFS_STORAGE_KEY]: JSON.stringify({ selectedEngineId: "claude" }),
      [APP_FIXTURE_STORAGE_KEY]: JSON.stringify({ discovery: SINGLE_ENGINE_DISCOVERY }),
    },
  });
  await app.waitUntil(() => {
    const state = app.window("console").state();
    return state !== null && isExpectedConsoleSize(state);
  }, { timeout: 15000 });
  const state = app.window("console").state()!;
  expect(isExpectedConsoleSize(state)).toBe(true);
  // The headless test display is a fixed 1920x1080 work area, so a regression must keep the exact console content.
  if (state.display === "0000000000000001") {
    expect(state.contentBounds.size).toEqual(CONSOLE_CONTENT);
  }
  expect(app.shows("id:onboarding")).toBe(false);
});

test("verified setup completion expands the real console window from 800x560 to 1360x860", async () => {
  const app = await open("./App.tsx", {
    ...DESKTOP,
    host: { params: { mstarAppFixtureMode: true } },
    storage: {
      [APP_FIXTURE_STORAGE_KEY]: JSON.stringify({ discovery: SINGLE_ENGINE_DISCOVERY }),
    },
  });
  await app.waitUntil(() => app.accessibility("id:onboarding-primary")?.disabled === true, { timeout: 15000 });
  await app.waitUntil(() => app.accessibility("id:engine-row-claude")?.label === "Claude Code：已就绪", { timeout: 15000 });
  expect(app.window("console").state()?.contentBounds.size).toEqual({ width: 800, height: 560 });
  await app.press("id:engine-row-claude");
  await app.waitUntil(() => app.texts().includes("驱动引擎已就绪"), { timeout: 15000 });
  await app.press("id:onboarding-primary");
  await app.waitUntil(() => {
    const state = app.window("console").state();
    return state !== null && isExpectedConsoleSize(state);
  }, { timeout: 15000 });
  const state = app.window("console").state()!;
  expect(isExpectedConsoleSize(state)).toBe(true);
  // The headless test display is a fixed 1920x1080 work area, so a regression must keep the exact console content.
  if (state.display === "0000000000000001") {
    expect(state.contentBounds.size).toEqual(CONSOLE_CONTENT);
  }
});

test("a single ready engine enters the Hub, and Settings shows its official name with 更换驱动引擎", async () => {
  const app = await open("./probes/onboarding/App.tsx", DESKTOP);
  await app.waitUntil(() => app.texts().includes("未找到可用的驱动引擎"), { timeout: 15000 });
  await app.press("id:probe-single-ready");
  await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 10000 });
  await app.press("id:onboarding-rescan");
  await app.waitUntil(() => app.accessibility("id:engine-row-claude")?.label === "Claude Code：已就绪", { timeout: 15000 });
  expect(app.accessibility("id:engine-row-claude")).toMatchObject({ selected: false });
  expect(app.accessibility("id:onboarding-primary")).toMatchObject({ disabled: true });
  await app.press("id:engine-row-claude");
  await app.waitUntil(() => app.texts().includes("驱动引擎已就绪"), { timeout: 15000 });
  expect(app.accessibility("id:engine-row-claude")).toMatchObject({
    selected: true,
    label: "Claude Code：已就绪",
  });
  expect(app.accessibility("id:onboarding-primary")).toMatchObject({ disabled: false });

  await app.press("id:onboarding-primary");
  await app.waitUntil(() => app.shows("id:hub-settings"), { timeout: 15000 });
  expect(app.texts()).toContain("设置已完成");
  expect(app.texts()).toContain("Claude Code");
  expect(app.texts()).toContain("更换驱动引擎");
  expect(app.shows("id:onboarding")).toBe(false);
  expect(app.shows("id:appearance-settings")).toBe(false);

  await app.press("id:hub-settings");
  await app.waitUntil(() => app.shows("id:appearance-settings"), { timeout: 15000 });
  expect(app.texts()).toContain("设置");
  expect(app.texts()).toContain("Claude Code");
  expect(app.shows("id:settings-change-engine")).toBe(true);
  await app.press("id:settings-back");
  await app.waitUntil(() => app.shows("id:hub-settings"), { timeout: 15000 });
  expect(app.shows("id:appearance-settings")).toBe(false);
});

const ACTIONS = ["检查更新", "重新确认更新", "重试撤回", "下载更新", "立即重启安装"] as const;

test("the Settings update panel offers exactly one action and accepts its press", async () => {
  const app = await open("./probes/update-action/App.tsx", DESKTOP);
  await app.press("id:hub-settings");
  await app.scroll("id:hub-scroll", 800);
  await app.waitUntil(
    () => {
      const texts = app.texts();
      return (
        texts.includes("应用更新") &&
        texts.some((text) => text.startsWith("当前版本")) &&
        texts.some((text) => text.startsWith("尚未检查更新"))
      );
    },
    { timeout: 15000 },
  );
  const actions = () => app.texts().filter((text) => (ACTIONS as readonly string[]).includes(text));
  expect(actions()).toHaveLength(1);
  await app.press("id:update-action");
  await app.waitUntil(
    () => app.texts().some((text) => text.startsWith("发现新版本")) && actions().length === 1,
    { timeout: 15000 },
  );
});

test("the Settings action drives a real controller through check, download and restart", async () => {
  const app = await open("./probes/update-action/App.tsx", DESKTOP);
  await app.press("id:hub-settings");
  await app.scroll("id:hub-scroll", 800);
  await app.waitUntil(() => app.texts().includes("尚未检查更新。"), { timeout: 15000 });
  await app.press("id:update-action");
  await app.waitUntil(() => app.texts().includes("发现新版本 0.2.0。"), { timeout: 15000 });
  await app.press("id:update-action");
  await app.waitUntil(() => app.texts().includes("更新已下载，重启后完成安装。"), { timeout: 15000 });
  await app.press("id:update-action");
  await app.waitUntil(() => app.texts().includes("正在确认安装结果…"), { timeout: 15000 });
  expect(app.texts().some((text) => (ACTIONS as readonly string[]).includes(text))).toBe(false);
});

test("the Hub opens Settings and Back returns to it", async () => {
  const app = await open("./probes/update-action/App.tsx", DESKTOP);
  await app.waitUntil(() => app.shows("id:hub-settings"), { timeout: 15000 });
  expect(app.texts()).toContain("设置已完成");
  expect(app.shows("id:appearance-settings")).toBe(false);

  await app.press("id:hub-settings");
  await app.waitUntil(() => app.shows("id:appearance-settings"), { timeout: 15000 });
  expect(app.texts()).toContain("设置");

  await app.press("id:settings-back");
  await app.waitUntil(() => app.shows("id:hub-settings"), { timeout: 15000 });
  expect(app.shows("id:appearance-settings")).toBe(false);
});

test("a restored rollback stays visible in Settings, honestly reported", async () => {
  const app = await open("./probes/update-panel/App.tsx", DESKTOP);
  await app.waitUntil(
    () => app.texts().includes("上次更新未成功，已恢复到原来的版本。"),
    { timeout: 15000 },
  );
  expect(app.texts().join("\n")).not.toContain("/tmp/");
});

test("a pending snapshot stops claiming pending once the settle clears it", async () => {
  const app = await open("./probes/update-settle/App.tsx", DESKTOP);
  // The probe seeds Settings with the pending snapshot the controller
  // exposes while settlement runs: the line must be there before anything
  // settles, so the test cannot pass early against a stale snapshot.
  await app.waitUntil(() => app.texts().includes("上次更新正在确认。"), { timeout: 15000 });
  await app.press("id:settle-now");
  await app.waitUntil(() => app.texts().includes("settle-complete"), { timeout: 15000 });
  expect(app.texts()).not.toContain("上次更新正在确认。");
});

test("an install failure shows its recovery beside it, with the retry", async () => {
  const app = await open("./probes/update-error/App.tsx", DESKTOP);
  await app.waitUntil(() => app.shows("id:update-error"), { timeout: 15000 });
  const texts = app.texts();
  expect(texts).toContain("更新未完成，自动清理也未完成。");
  expect(texts).toContain("重试撤回");
  expect(texts.join("\n")).not.toMatch(/ERR_|WITHDRAW_|the bundle|helper is wedged/);
});

test("start-at-login is shown and changed from Settings", async () => {
  const app = await open("./probes/update-action/App.tsx", DESKTOP);
  await app.press("id:hub-settings");
  await app.waitUntil(() => app.shows("id:login"), { timeout: 15000 });
  expect(app.texts()).toContain("已关闭");
  expect(app.texts()).toContain("开启开机启动");
  await app.press("id:login");
  await app.waitUntil(() => app.texts().includes("已开启"), { timeout: 15000 });
  expect(app.texts()).toContain("关闭开机启动");
});

test("reading preferences opens the console window directly at its saved size without flashing onboarding", async () => {
  const app = await open("./App.tsx", {
    ...DESKTOP,
    host: { params: { mstarAppFixtureMode: true } },
    storage: {
      [PREFS_STORAGE_KEY]: JSON.stringify({ selectedEngineId: "claude" }),
      [APP_FIXTURE_STORAGE_KEY]: JSON.stringify({
        discovery: SINGLE_ENGINE_DISCOVERY,
        prefsDelayMs: 400,
      }),
    },
  });
  expect(app.windowIds()).toEqual(["pet"]);
  expect(app.shows("id:onboarding")).toBe(false);
  await app.waitUntil(() => app.windowIds().includes("console"), { timeout: 15000 });
  await app.waitUntil(() => {
    const state = app.window("console").state();
    return state !== null && app.shows("id:foreman-console") && isExpectedConsoleSize(state);
  }, { timeout: 15000 });
  const state = app.window("console").state()!;
  expect(isExpectedConsoleSize(state)).toBe(true);
  // The headless test display is a fixed 1920x1080 work area, so a regression must keep the exact console content.
  if (state.display === "0000000000000001") {
    expect(state.contentBounds.size).toEqual(CONSOLE_CONTENT);
  }
  expect(app.shows("id:onboarding")).toBe(false);
  expect(app.shows("id:foreman-console")).toBe(true);
});

test("a small display clamps the console content to the work area without going below its minimum", () => {
  const area = { origin: { x: 0, y: 0 }, size: { width: 1280, height: 700 } };
  const chrome = 28;
  const bounds = { origin: { x: 0, y: 0 }, size: { width: CONSOLE_CONTENT.width, height: CONSOLE_CONTENT.height + chrome } };
  const contentBounds = { origin: { x: 0, y: chrome }, size: { ...CONSOLE_CONTENT } };
  const request = fitRequest({ phase: "console", bounds, contentBounds, area, animated: false, target: null });
  expect(request).not.toBeNull();
  const contentSize = {
    width: request!.size.width - (bounds.size.width - contentBounds.size.width),
    height: request!.size.height - (bounds.size.height - contentBounds.size.height),
  };
  expect(contentSize).toEqual({ width: 1280, height: 700 - chrome });
  expect(contentSize.width).toBeLessThan(CONSOLE_CONTENT.width);
  expect(contentSize.height).toBeLessThan(CONSOLE_CONTENT.height);
  expect(contentSize.width).toBeGreaterThanOrEqual(MIN_CONTENT.width);
  expect(contentSize.height).toBeGreaterThanOrEqual(MIN_CONTENT.height);
});

test("isExpectedConsoleSize discriminates the clamped console frame from onboarding and oversized frames", () => {
  const chrome = 28;
  const stateAt = (width: number, height: number): WindowState => {
    const bounds = { origin: { x: 0, y: 0 }, size: { width, height: height + chrome } };
    return {
      mode: "normal",
      minimized: false,
      visible: true,
      focused: true,
      bounds,
      contentBounds: { origin: { x: 0, y: chrome }, size: { width, height } },
      placement: { mode: "normal", bounds },
      display: "0000000000000001",
      scaleFactor: 2,
    };
  };
  const smallArea = { origin: { x: 0, y: 0 }, size: { width: 1280, height: 700 } };
  const largeArea = { origin: { x: 0, y: 0 }, size: { width: 1920, height: 1080 } };
  const tinyArea = { origin: { x: 0, y: 0 }, size: { width: 800, height: 560 + chrome } };
  const clampState = stateAt(1280, 672);
  const onboardingState = stateAt(800, 560);
  const largeState = stateAt(1360, 860);
  expect(isExpectedConsoleSize(clampState)).toBe(true);
  expect(isExpectedConsoleSize(clampState, smallArea)).toBe(true);
  expect(isExpectedConsoleSize(clampState, largeArea)).toBe(false);
  expect(isExpectedConsoleSize(onboardingState, smallArea)).toBe(false);
  expect(isExpectedConsoleSize(onboardingState, tinyArea)).toBe(false);
  expect(isExpectedConsoleSize(onboardingState)).toBe(false);
  expect(isExpectedConsoleSize(largeState, smallArea)).toBe(false);
  expect(isExpectedConsoleSize(largeState, largeArea)).toBe(true);
  expect(isExpectedConsoleSize(largeState)).toBe(true);
});

test("petVisible controls the production Pet window open state from the console entry", async () => {
  const app = await open("./App.tsx", CONSOLE_FIXTURE_OPTIONS);
  await app.waitUntil(() => app.shows("id:foreman-console") && app.shows("id:workbench-topbar"), { timeout: 15000 });
  await app.waitUntil(() => app.window("pet").state()?.visible === true, { timeout: 10000 });

  await app.press("id:rail-item-pet");
  await app.waitUntil(() => app.shows("id:pet-popover"), { timeout: 10000 });
  expect(app.texts("id:pet-popover-window-state").join("")).toContain("显示中");
  await app.press("id:pet-popover-toggle");
  await app.waitUntil(() => app.window("pet").state()?.visible !== true, { timeout: 10000 });
  await app.waitUntil(() => app.texts("id:pet-popover-window-state").join("").includes("已隐藏"), { timeout: 10000 });
  await app.press("id:pet-popover-toggle");
  await app.waitUntil(() => app.window("pet").state()?.visible === true, { timeout: 10000 });
});

test("in-console settings entry opens the memory module inside the workbench shell", async () => {
  const app = await open("./App.tsx", CONSOLE_FIXTURE_OPTIONS);
  await app.waitUntil(() => app.shows("id:workbench-topbar"), { timeout: 15000 });

  await app.press("id:rail-item-settings");
  await app.waitUntil(() => app.shows("id:hub-settings-view"), { timeout: 10000 });
  expect(app.shows("id:workbench-rail")).toBe(true);
  expect(app.shows("id:workbench-topbar")).toBe(true);

  await app.scroll("id:hub-settings-view", 700);
  expect(app.texts("id:settings-open-full").join("")).toContain("管理偏好");
  await app.press("id:settings-open-full");
  await app.waitUntil(() => app.shows("id:memory-module-view"), { timeout: 10000 });
  expect(app.shows("id:hub-settings-view")).toBe(false);
  expect(app.shows("id:settings-view")).toBe(false);
  expect(app.shows("id:workbench-rail")).toBe(true);
  expect(app.shows("id:workbench-topbar")).toBe(true);
  expect(app.texts("id:console-header-title")).toEqual(["记忆与经验"]);
});

test("mounts one production pet overlay that never takes focus", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.waitUntil(() => app.windowIds().includes("console"), { timeout: 15000 });
  expect([...app.windowIds()].sort()).toEqual(["console", "pet"]);
  const pet = app.window("pet").state();
  expect(pet).toMatchObject({ visible: true, focused: false });
  expect(pet?.contentBounds.size.width).toBe(64);
  expect(pet?.contentBounds.size.height).toBe(64);
  expect(app.texts()).not.toContain("Morning Star");
  expect(app.accessibility("id:pet-worker")).toMatchObject({ role: "button", label: "小星桌宠，点击回到看板并查看待定事项" });
});

test("the real App starts a bounded engine scan on its own and offers one stop action", async () => {
  const app = await open("./App.tsx", {
    ...DESKTOP,
    host: { params: { mstarAppFixtureMode: true } },
    storage: { "mstar.appFixture": JSON.stringify({ discoverDelayMs: 5000 }) },
  });
  await app.waitUntil(() => started(app), { timeout: 15000 });
  expect(app.texts()).toContain("正在扫描本机驱动引擎");
  expect(app.texts().filter((text) => text === "停止检查")).toHaveLength(1);
  expectCleanCopy(app.texts());
  await app.press("id:onboarding-stop");
  await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 15000 });
});

test("all five probe scenarios keep the primary action inside the 720 x 560 surface", async () => {
  const app = await open("./probes/onboarding/App.tsx", { platform: "macos", width: 720, height: 700 });
  await app.waitUntil(() => app.texts().includes("未找到可用的驱动引擎"), { timeout: 15000 });
  const scenarios: readonly { id: string; row?: string; rowLabel?: string; ready: string }[] = [
    { id: "multi-mixed", row: "id:engine-row-claude", rowLabel: "Claude Code：已就绪", ready: "驱动引擎已就绪" },
    { id: "single-ready", row: "id:engine-row-claude", rowLabel: "Claude Code：已就绪", ready: "驱动引擎已就绪" },
    { id: "auth-unavailable", row: "id:engine-row-codex", rowLabel: "Codex：需登录", ready: "Codex 尚未完成登录授权" },
    {
      id: "untrusted-and-probe-failed",
      row: "id:engine-row-kimi",
      rowLabel: "Kimi Code：未通过信任",
      ready: "Kimi Code 未通过本机信任检查",
    },
    { id: "none-installed", ready: "未找到可用的驱动引擎" },
  ];
  for (const scenario of scenarios) {
    await app.press(`id:probe-${scenario.id}`);
    await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 10000 });
    await app.press("id:onboarding-rescan");
    if (scenario.row !== undefined && scenario.rowLabel !== undefined) {
      const row = scenario.row;
      await app.waitUntil(() => app.accessibility(row)?.label === scenario.rowLabel, { timeout: 15000 });
      await app.press(row);
    }
    await app.waitUntil(() => app.texts().join("\n").includes(scenario.ready), { timeout: 15000 });
    const surface = app.layout("id:probe-surface");
    const action = app.layout("id:onboarding-primary");
    expect(surface).not.toBeNull();
    expect(action).not.toBeNull();
    expect(surface!.width).toBe(720);
    expect(surface!.height).toBe(560);
    expect(action!.clipped).toBe(false);
    expect(surface!.y + surface!.height - (action!.y + action!.height) >= 8).toBe(true);
    expectCleanCopy(app.texts());
  }
});

test("the compact 720 x 560 surface keeps the engine list, guide and action reachable", async () => {
  const app = await open("./probes/onboarding/App.tsx", { platform: "macos", width: 720, height: 700 });
  await app.waitUntil(() => app.shows("id:guide-step-1"), { timeout: 15000 });
  const root = app.layout("id:onboarding");
  const surface = app.layout("id:probe-surface");
  const action = app.layout("id:onboarding-primary");
  expect(root).not.toBeNull();
  expect(surface).not.toBeNull();
  expect(action).not.toBeNull();
  // The product view is the fixed 720 x 560 compact surface inside the probe window.
  expect(surface!.width).toBe(720);
  expect(surface!.height).toBe(560);
  expect(root!.width).toBe(720);
  expect(root!.height).toBe(560);

  const bottom = surface!.y + surface!.height;
  expect(action!.clipped).toBe(false);
  expect(bottom - (action!.y + action!.height) >= 8).toBe(true);

  expect(app.layout("id:onboarding-scroll")).not.toBeNull();
  await app.waitUntil(() => app.layout("id:guide-step-1")?.clipped === false, { timeout: 10000 });
  expect(app.layout("id:onboarding-primary")!.clipped).toBe(false);
});

test("Settings shows the fixed Factory Soft dark default and the shipped MIT notice", async () => {
  const app = await open("./probes/update-action/App.tsx", DESKTOP);
  await app.press("id:hub-settings");
  await app.waitUntil(() => app.shows("id:appearance-settings"), { timeout: 15000 });
  const texts = app.texts();
  expect(texts).toContain("深色");
  expect(texts).toContain("晨星柔光 · Factory Soft");
  expect(texts).not.toContain("浅色");
  expect(texts).not.toContain("跟随系统");
  expect(app.storage()["factory-soft.appearance"]).toBeUndefined();

  await app.scroll("id:hub-scroll", 800);
  await app.press("id:appearance-license-toggle");
  await app.waitUntil(
    () => app.texts().some((text) => text.includes("Copyright (c) 2026 DesignMe")),
    { timeout: 15000 },
  );
  expect(app.texts().some((text) => text.includes("Permission is hereby granted"))).toBe(true);
  expect(app.storage()["factory-soft.appearance"]).toBeUndefined();
});

test("Settings keeps its title and first section visible in one scroll", async () => {
  const app = await open("./probes/update-action/App.tsx", DESKTOP);
  await app.press("id:hub-settings");
  await app.waitUntil(() => app.shows("id:appearance-settings"), { timeout: 15000 });
  const scroll = app.layout("id:hub-scroll");
  const title = app.layout("id:settings-title");
  const first = app.layout("id:updates");
  expect(scroll).not.toBeNull();
  expect(title).not.toBeNull();
  expect(first).not.toBeNull();
  expect(title!.clipped).toBe(false);
  expect(title!.y).toBeGreaterThanOrEqual(scroll!.y);
  expect(first!.clipped).toBe(false);
  expect(first!.y + first!.height).toBeLessThanOrEqual(scroll!.y + scroll!.height);
});

test("Settings reports its intrinsic height, and the expanded licence grows it", async () => {
  const app = await open("./probes/update-action/App.tsx", DESKTOP);
  const measured = () =>
    Number(app.texts().find((text) => text.startsWith("measured="))?.slice("measured=".length) ?? 0);
  await app.press("id:hub-settings");
  await app.waitUntil(() => measured() > 0, { timeout: 15000 });
  const collapsed = measured();
  await app.scroll("id:hub-scroll", 800);
  await app.press("id:appearance-license-toggle");
  await app.waitUntil(() => measured() > collapsed, { timeout: 15000 });
});

test("the Pet entry raises the console without opening settings", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.waitUntil(() => app.shows("id:onboarding"), { timeout: 15000 });
  await app.press("id:pet-worker");
  await app.waitUntil(() => app.window("console").state()?.visible === true, { timeout: 15000 });
  expect(app.shows("id:onboarding")).toBe(true);
  expect(app.shows("id:appearance-settings")).toBe(false);
  expect(app.shows("id:hub-settings")).toBe(false);
  expect(app.shows("id:foreman-console")).toBe(false);
  expect(app.window("pet").state()).toMatchObject({ focused: false });
});

test("dragging the Pet worker never changes the console surface", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.waitUntil(() => app.shows("id:onboarding"), { timeout: 15000 });
  await app.drag("id:pet-worker", { x: 28, y: 20 });
  await app.wait(150);
  expect(app.window("console").state()).toMatchObject({ visible: true });
  expect(app.shows("id:onboarding")).toBe(true);
  expect(app.shows("id:appearance-settings")).toBe(false);
  expect([...app.windowIds()].sort()).toEqual(["console", "pet"]);
});

test("without the application capability the shortcut, login and quit are refused", async () => {
  const app = await open("./probes/no-application/App.tsx", DESKTOP);
  await app.waitUntil(() => app.texts().includes("shortcut=unavailable"), { timeout: 15000 });
  await app.waitUntil(() => app.texts().includes("login=unavailable"), { timeout: 15000 });
  await app.press("id:quit");
  await app.wait(200);
  expect(app.texts()).toContain("shortcut=unavailable");
  expect(app.windowIds()).toEqual(["console"]);
});
