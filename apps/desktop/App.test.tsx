import { expect, open, test } from "nsh/test";
import { createBus } from "../../packages/hub/src/bus.ts";
import type { Factory } from "../../packages/node/src/domain/factory.ts";
import { engineAlertFor, startupView } from "./src/app-startup";
import type { PetActivity } from "./src/components/PetDock";
import { petActivityFor, watchPetActivity, workerActivityFor } from "./src/console-state";
import { PET_CUE_LABELS, petCueFromSceneEvent } from "./src/console-state-scene";
import {
  readPreferences,
  writePreferences,
  type PreferencesIo,
} from "./src/preferences";

// A desktop app headless, so the same lifecycle assertions hold on `nsh test`
// and on `nsh test App.test.tsx --target macos`. The stand-ins and steps that
// only the headless engine has (`modules`, `reopen`, reading whether the app
// quit) live in App.lifecycle.test.ts, which CI runs headless.
const DESKTOP = { platform: "macos" } as const;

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

test("changing the driving engine clears the stored model preference", async () => {
  const root = "/Users/example/Library/Application Support/dev.42ch.mstar-factory";
  const files = new Map<string, string>();
  const io: PreferencesIo = {
    async mkdir() {},
    async readFile(path) {
      const value = files.get(path);
      if (value === undefined) throw new Error("ENOENT");
      return value;
    },
    async writeFile(path, data) {
      files.set(path, data);
    },
    async rename(from, to) {
      const value = files.get(from);
      if (value === undefined) throw new Error("ENOENT");
      files.delete(from);
      files.set(to, value);
    },
    async unlink(path) {
      files.delete(path);
    },
  };
  const stored = {
    selectedEngineId: "claude",
    model: { provider: "openai", modelId: "gpt-5.2" },
  };
  expect(await writePreferences(root, stored, io)).toBe(true);
  expect(await readPreferences(root, io)).toEqual(stored);

  expect(await writePreferences(root, { selectedEngineId: "codex" }, io)).toBe(true);
  expect(await readPreferences(root, io)).toEqual({ selectedEngineId: "codex" });
});

test("missing, corrupt and wrong-shape stored preferences route to onboarding and valid ones to console", async () => {
  let raw: string | null = null;
  const io: PreferencesIo = {
    async mkdir() {},
    async readFile() {
      if (raw === null) throw new Error("ENOENT");
      return raw;
    },
    async writeFile(_path, data) {
      raw = data;
    },
    async rename() {},
    async unlink() {},
  };
  const root = "/virtual/prefs";

  expect(await readPreferences(root, io)).toBeNull();
  expect(startupView(await readPreferences(root, io))).toBe("onboarding");

  for (const bad of ["{not-json", JSON.stringify({ model: { modelId: "m1" } }), JSON.stringify({ selectedEngineId: "" })]) {
    raw = bad;
    const loaded = await readPreferences(root, io);
    expect(loaded).toBeNull();
    expect(startupView(loaded)).toBe("onboarding");
  }

  raw = JSON.stringify({ selectedEngineId: "codex", model: { modelId: "gpt-5.2" } });
  const saved = await readPreferences(root, io);
  expect(saved).toEqual({ selectedEngineId: "codex", model: { modelId: "gpt-5.2" } });
  expect(startupView(saved)).toBe("console");
});

test("PetCue event mapping labels scene cues and preserves fallback on ignored events", () => {
  const fallback = { kind: "collaborating", label: PET_CUE_LABELS.collaborating } as const;
  const started = petCueFromSceneEvent(
    { id: "e1", kind: "actor_started", occurredAtMs: 1, actorId: "actor-1" },
    fallback,
  );
  expect(started).toMatchObject({ kind: "working", label: PET_CUE_LABELS.working, sourceNodeId: "actor-1" });
  expect(petCueFromSceneEvent({ id: "e2", kind: "deliverable_ready", occurredAtMs: 2 }).label).toBe(
    PET_CUE_LABELS.deliverable_ready,
  );
  expect(petCueFromSceneEvent({ id: "e3", kind: "decision_requested", occurredAtMs: 3 }, fallback).kind).toBe(
    "needs_control",
  );
  expect(petCueFromSceneEvent({ id: "e4", kind: "memory_updated", occurredAtMs: 4 }, fallback)).toEqual(fallback);
});

test("pet worker aggregate drives working state and keeps open-alarm precedence", () => {
  const active = workerActivityFor([
    { address: "t1", state: "working", labels: { factory_id: "f1" } },
    { address: "t2", state: "finished", labels: { factory_id: "f1" } },
  ]);
  expect(active).toEqual({ active: 1 });
  const working = petActivityFor(0, false, active.active);
  expect(working).toEqual({ mode: "working", label: "运行中", count: 0 });
  expect(petActivityFor(1, false, active.active).mode).toBe("needs-attention");
  expect(petActivityFor(0, false, workerActivityFor([]).active).mode).toBe("idle");
});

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

test("r3 startup state machine only routes null preferences to onboarding and names unavailable engines", () => {
  expect(startupView(undefined)).toBe("loading");
  expect(startupView(null)).toBe("onboarding");
  expect(startupView({ selectedEngineId: "claude" })).toBe("console");
  const alert = engineAlertFor("claude", {
    entry: "claude",
    available: false,
    catalogTier: "unavailable",
    reason: "auth_unavailable",
  });
  expect(alert).toContain("Claude Code");
  expect(alert).toContain("更换驱动引擎");
  expectCleanCopy([alert ?? ""]);
});

test("the console opens on the guided setup and starts its own check", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.waitUntil(() => started(app), { timeout: 15000 });
  const texts = app.texts();
  expect(texts).toContain("选择驱动引擎");
  expect(texts).toContain("就绪");
  expect(texts).not.toContain("环境");
  expect(texts).not.toContain("账号");
  expect(texts).not.toContain("外部 Harness");
  expectCleanCopy(texts);
  // Setup starts automatically: there is no manual start button or legacy selector bar.
  expect(texts).not.toContain("检查已有环境");
  expect(texts).not.toContain("连接你的 Foreman");
  expect(app.shows("id:onboarding-hint")).toBe(false);
  expect(app.shows("id:onboarding-disclosure")).toBe(false);
  expect(app.shows("id:engine-trigger")).toBe(false);
  expect(app.shows("id:engine-bar")).toBe(false);
  // Before setup completes, no Settings, update, host-status or Hub surface renders.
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
  expect(emptyTexts).not.toContain("ACP");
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
  expect(app.texts()).toContain("查看全部 26 个支持列表");
  await app.press("id:catalog-toggle");
  await app.waitUntil(() => !app.shows("id:catalog-list"), { timeout: 10000 });

  // 进入工厂 stays disabled on the empty state.
  expect(app.accessibility("id:onboarding-primary")).toMatchObject({ disabled: true });
  expect(app.shows("id:onboarding")).toBe(true);
  expect(app.shows("id:hub-settings")).toBe(false);

  await app.press("id:probe-multi-mixed");
  await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 10000 });
  await app.press("id:onboarding-rescan");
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
    label: "Codex：待检测",
  });
  expect(app.accessibility("id:engine-row-dsh")).toMatchObject({
    selected: false,
    label: "DeepSeek Harness：待检测",
  });

  // Selecting Codex probes it on demand and shows exact-engine auth recovery.
  await app.press("id:engine-row-codex");
  await app.waitUntil(() => app.texts().includes("Codex 尚未完成登录授权"), { timeout: 15000 });
  const recovery = app.texts().join("\n");
  expect(recovery).toContain("Codex");
  expect(recovery).toContain("重新检查 Codex");
  expect(recovery).toContain("需登录");
  expectCleanCopy(app.texts());
  expect(app.accessibility("id:onboarding-primary")).toMatchObject({ disabled: true });
  expect(app.shows("id:onboarding")).toBe(true);

  // Another discovered engine stays clickable and becomes the new ready selection.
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
  await app.waitUntil(() => app.texts().includes("驱动引擎已就绪"), { timeout: 15000 });
  expect(app.shows("id:hub-settings")).toBe(false);
});

test("Variant A probe renders untrusted, probe-failed and auth-unavailable recovery with other engines clickable", async () => {
  const app = await open("./probes/onboarding/App.tsx", DESKTOP);
  await app.waitUntil(() => app.texts().includes("未找到可用的驱动引擎"), { timeout: 15000 });

  await app.press("id:probe-untrusted-and-probe-failed");
  await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 10000 });
  await app.press("id:onboarding-rescan");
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
  await app.waitUntil(() => app.texts().includes("Codex 尚未完成登录授权"), { timeout: 15000 });
  expect(app.accessibility("id:engine-row-codex")).toMatchObject({
    selected: true,
    label: "Codex：需登录",
  });
  expect(app.texts()).toContain("重新检查 Codex");
  expect(app.texts().join("\n")).not.toContain("credential");
});

test("a single ready engine enters the Hub, and Settings shows its official name with 更换驱动引擎", async () => {
  const app = await open("./probes/onboarding/App.tsx", DESKTOP);
  await app.waitUntil(() => app.texts().includes("未找到可用的驱动引擎"), { timeout: 15000 });
  await app.press("id:probe-single-ready");
  await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 10000 });
  await app.press("id:onboarding-rescan");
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
  // Settings scrolls on the native viewport: bring the update section into
  // view, as a user would, before asserting and pressing it.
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
  // The restart committed: Settings is verifying and offers no action.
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
  // completeUpdate() and the post-settle updateStatus() refresh have run.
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

test("mounts one production pet overlay that never takes focus", async () => {
  const app = await open("./App.tsx", DESKTOP);
  expect(app.windowIds()).toEqual(["console", "pet"]);
  const pet = app.window("pet").state();
  expect(pet).toMatchObject({ visible: true, focused: false });
  expect(pet?.contentBounds.size.width).toBe(64);
  expect(pet?.contentBounds.size.height).toBe(64);
  expect(app.texts()).not.toContain("Morning Star");
  expect(app.accessibility("id:pet-worker")).toMatchObject({ role: "button", label: "小星桌宠，点击回到看板并查看待定事项" });
});

test("the real App starts a bounded engine scan on its own and offers one stop action", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.waitUntil(() => started(app), { timeout: 15000 });
  expectCleanCopy(app.texts());
  if (app.texts().includes("正在扫描本机驱动引擎")) {
    expect(app.texts().filter((text) => text === "停止检查")).toHaveLength(1);
    await app.press("id:onboarding-stop");
    await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 15000 });
  }
});

test("all five probe scenarios keep the primary action inside the 720 x 560 surface", async () => {
  const app = await open("./probes/onboarding/App.tsx", { platform: "macos", width: 720, height: 700 });
  await app.waitUntil(() => app.texts().includes("未找到可用的驱动引擎"), { timeout: 15000 });
  const scenarios = [
    { id: "multi-mixed", ready: "驱动引擎已就绪" },
    { id: "single-ready", ready: "驱动引擎已就绪" },
    { id: "auth-unavailable", ready: "Codex 尚未完成登录授权" },
    { id: "untrusted-and-probe-failed", ready: "Kimi Code 未通过本机信任检查" },
    { id: "none-installed", ready: "未找到可用的驱动引擎" },
  ] as const;
  for (const scenario of scenarios) {
    await app.press(`id:probe-${scenario.id}`);
    await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 10000 });
    await app.press("id:onboarding-rescan");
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

  // The fixed action bar stays inside the surface even while the guide is expanded.
  const bottom = surface!.y + surface!.height;
  expect(action!.clipped).toBe(false);
  expect(bottom - (action!.y + action!.height) >= 8).toBe(true);

  // The guide's read-only steps are reachable in the one body scroll surface.
  await app.scroll("id:onboarding-scroll", 800);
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
  expect(app.windowIds()).toEqual(["console", "pet"]);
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
