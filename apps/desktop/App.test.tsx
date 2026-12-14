import { expect, open, test } from "nsh/test";

// A desktop app headless, so the same lifecycle assertions hold on `nsh test`
// and on `nsh test App.test.tsx --target macos`.
const DESKTOP = { platform: "macos" } as const;

/** The guided journey's own titles: whichever one the real probe answers, setup has started. */
const SETUP_TITLES = [
  "准备环境",
  "正在检查环境",
  "暂时无法验证",
  "安装 Node.js",
  "安装 DSH",
  "更换 Node.js",
  "更换 DSH 版本",
  "缺少 Foreman 配置",
  "修复专用配置目录",
  "检查专用配置",
  "重新确认环境",
  "重新确认 DSH",
  "确认 DeepSeek 账号",
  "登录 Foreman 账号",
  "环境已就绪",
] as const;

const started = (app: { texts(): string[] }) =>
  app.texts().some((text) => (SETUP_TITLES as readonly string[]).includes(text));

test("the console opens on the guided setup and starts its own check", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.waitUntil(() => started(app), { timeout: 15000 });
  const texts = app.texts();
  expect(texts).toContain("环境");
  expect(texts).toContain("账号");
  expect(texts).toContain("完成");
  // The one shipped engine is visible without an extra click, and its rows are its own.
  expect(texts).toContain("工厂引擎");
  expect(texts).toContain("DSH ▾");
  expect(texts).toContain("Node.js");
  expect(texts).toContain("DSH");
  // Setup starts automatically: there is no manual start button and no routine description.
  expect(texts).not.toContain("检查已有环境");
  expect(texts).not.toContain("连接你的 Foreman");
  expect(app.shows("id:onboarding-hint")).toBe(false);
  expect(app.shows("id:onboarding-disclosure")).toBe(false);
  // Before setup completes, no Settings, update, host-status or Hub surface renders.
  expect(app.shows("id:appearance-settings")).toBe(false);
  expect(app.shows("id:updates")).toBe(false);
  expect(app.shows("id:hub-settings")).toBe(false);
});

test("the inline engine selector shows the one real option and closes without changing it", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.waitUntil(() => app.shows("id:engine-trigger"), { timeout: 15000 });
  expect(app.accessibility("id:engine-trigger")).toMatchObject({ expanded: false });

  await app.press("id:engine-trigger");
  await app.waitUntil(() => app.shows("id:engine-option-dsh"), { timeout: 10000 });
  expect(app.accessibility("id:engine-option-dsh")).toMatchObject({ role: "option", selected: true });
  expect(app.texts()).toContain("DSH / DeepSeek Harness");

  await app.press("id:engine-option-dsh");
  await app.waitUntil(() => !app.shows("id:engine-option-dsh"), { timeout: 10000 });
  expect(app.accessibility("id:engine-trigger")).toMatchObject({ expanded: false });
  expect(app.texts()).toContain("DSH ▾");

  // Escape closes an opened list because opening moves keyboard focus into the selector.
  await app.press("id:engine-trigger");
  await app.waitUntil(() => app.shows("id:engine-option-dsh"), { timeout: 10000 });
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:engine-option-dsh"), { timeout: 10000 });
  expect(app.texts()).toContain("DSH ▾");
  expect(app.accessibility("id:engine-trigger")).toMatchObject({ expanded: false });

  // The trigger closes the list again and the selection stays exactly as it was.
  await app.press("id:engine-trigger");
  await app.waitUntil(() => app.shows("id:engine-option-dsh"), { timeout: 10000 });
  await app.press("id:engine-trigger");
  await app.waitUntil(() => !app.shows("id:engine-option-dsh"), { timeout: 10000 });
  expect(app.texts()).toContain("DSH ▾");
  expect(app.accessibility("id:engine-trigger")).toMatchObject({ expanded: false });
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
  expect(app.accessibility("id:pet-worker")).toMatchObject({ role: "button", label: "打开控制台" });
});

test("closing the console during setup ends the app, its Pet included", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.waitUntil(() => app.shows("id:onboarding"), { timeout: 15000 });
  await app.window("console").pressClose();
  await app.wait(200);
  expect(app.quit()).toBe(true);
});

test("the guided probe advances from missing DSH through profile creation, account and the Hub", async () => {
  const app = await open("./probes/onboarding/App.tsx", DESKTOP);
  // The journey starts itself: Node passes, DSH is missing, and its recovery path is inline.
  await app.waitUntil(() => app.texts().includes("安装 DSH"), { timeout: 15000 });
  const initialTexts = app.texts();
  // One heading for the stage, no repeated guide heading, no full-row expander label, and no redundant 已通过 next to the Node tick.
  expect(initialTexts.filter((text) => text === "安装 DSH")).toHaveLength(1);
  expect(initialTexts).not.toContain("安装缺少的组件");
  expect(initialTexts).not.toContain("收起指引");
  expect(initialTexts.some((text) => text.includes("已通过"))).toBe(false);
  expect(initialTexts).toContain("未找到");
  expect(initialTexts).toContain("复制");
  expect(app.shows("id:engine-trigger")).toBe(true);
  expect(app.shows("id:guide-copy-1")).toBe(true);
  const command = initialTexts.find((text) => text.startsWith("npm install -g @deepseek-ai/dsh@"));
  expect(command).toBeDefined();

  // The headless clipboard answers "requested": the text is written, but the platform cannot
  // confirm it, so no success is claimed.
  await app.press("id:guide-copy-1");
  await app.waitUntil(() => app.clipboard() === command, { timeout: 10000 });
  await app.waitUntil(() => app.texts().includes("已请求复制，请确认"), { timeout: 10000 });
  expect(app.texts()).not.toContain("已复制上方命令。");
  expect(app.texts().filter((text) => text === "已复制")).toHaveLength(0);

  // The compact expander at the blocking row collapses and reopens without losing the row.
  await app.press("id:guide-toggle");
  await app.waitUntil(() => !app.shows("id:guide-copy-1"), { timeout: 10000 });
  expect(app.shows("id:row-status-dsh")).toBe(true);
  await app.press("id:guide-toggle");
  await app.waitUntil(() => app.shows("id:guide-copy-1"), { timeout: 10000 });

  // A missing dedicated configuration offers the one deliberate creation only.
  await app.press("id:probe-missing-profile");
  await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 10000 });
  expect(app.texts()).toContain("重新检查");
  await app.press("id:onboarding-primary");
  await app.waitUntil(() => app.texts().includes("缺少 Foreman 配置"), { timeout: 15000 });
  expect(app.texts()).toContain("创建 Foreman 配置");
  await app.press("id:guide-action");
  await app.waitUntil(() => app.texts().includes("确认 DeepSeek 账号"), { timeout: 15000 });

  // The account stage shows the real selection, and its switch dismisses without losing proof.
  expect(app.texts()).toContain("工厂引擎");
  expect(app.texts()).toContain("DSH / DeepSeek Harness");
  expect(app.texts()).toContain("更换引擎");
  await app.press("id:engine-change");
  await app.waitUntil(() => app.shows("id:engine-change-option-dsh"), { timeout: 10000 });
  expect(app.accessibility("id:engine-change-option-dsh")).toMatchObject({ selected: true });
  await app.press("id:engine-change-option-dsh");
  await app.waitUntil(() => !app.shows("id:engine-change-option-dsh"), { timeout: 10000 });
  expect(app.texts()).toContain("确认 DeepSeek 账号");
  expect(app.texts()).toContain("检查账号");

  // Escape dismisses the account selector too and keeps the account stage intact.
  await app.press("id:engine-change");
  await app.waitUntil(() => app.shows("id:engine-change-option-dsh"), { timeout: 10000 });
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:engine-change-option-dsh"), { timeout: 10000 });
  expect(app.texts()).toContain("确认 DeepSeek 账号");
  expect(app.texts()).toContain("检查账号");

  // Closing the single-option list keeps the account stage and its proof exactly as they were.
  await app.press("id:engine-change");
  await app.waitUntil(() => app.shows("id:engine-change-option-dsh"), { timeout: 10000 });
  await app.press("id:engine-change");
  await app.waitUntil(() => !app.shows("id:engine-change-option-dsh"), { timeout: 10000 });
  expect(app.texts()).toContain("确认 DeepSeek 账号");
  expect(app.texts()).toContain("检查账号");

  await app.press("id:onboarding-primary");
  await app.waitUntil(() => app.texts().includes("环境已就绪"), { timeout: 15000 });
  await app.press("id:onboarding-primary");
  await app.waitUntil(() => app.shows("id:hub-settings"), { timeout: 15000 });
  expect(app.texts()).toContain("设置已完成");
  expect(app.texts()).not.toContain("外观、应用更新和开机启动都在设置里。");
  expect(app.shows("id:onboarding")).toBe(false);
  expect(app.shows("id:appearance-settings")).toBe(false);

  await app.press("id:hub-settings");
  await app.waitUntil(() => app.shows("id:appearance-settings"), { timeout: 15000 });
  expect(app.texts()).toContain("设置");
  await app.press("id:settings-back");
  await app.waitUntil(() => app.shows("id:hub-settings"), { timeout: 15000 });
  expect(app.shows("id:appearance-settings")).toBe(false);
});

test("a confirmed clipboard write toggles the copy button in place once without a second banner", async () => {
  const app = await open("./probes/onboarding/App.tsx", {
    ...DESKTOP,
    modules: {
      nsh: {
        "Clipboard.writeText": () => Promise.resolve("written"),
      },
    },
  });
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
  await app.waitUntil(() => app.shows("id:guide-copy-1"), { timeout: 15000 });
  const before = app.clipboard();
  await app.press("id:guide-copy-1");
  await app.waitUntil(() => app.texts().includes("复制失败，请手动选择"), { timeout: 10000 });
  expect(app.clipboard()).toBe(before);
  expect(app.texts()).not.toContain("已复制上方命令。");
});

test("the probe keeps a held check live across a reopen and stops it once", async () => {
  const app = await open("./probes/onboarding/App.tsx", DESKTOP);
  await app.waitUntil(() => app.shows("id:onboarding"), { timeout: 15000 });
  await app.press("id:probe-missing-dsh");
  await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 10000 });
  await app.press("id:probe-hold");
  await app.press("id:onboarding-primary");
  await app.waitUntil(() => app.texts().includes("正在检查环境"), { timeout: 15000 });
  await app.reopen();
  expect(app.texts()).toContain("正在检查环境");
  expect(app.texts().filter((text) => text === "停止检查")).toHaveLength(1);
  expect(app.texts()).not.toContain("检查已停止");
  await app.press("id:onboarding-stop");
  await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 15000 });
});

test("the real App starts a bounded environment check on its own and offers one stop action", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.waitUntil(() => started(app), { timeout: 15000 });
  if (app.texts().includes("正在检查环境")) {
    expect(app.texts().filter((text) => text === "停止检查")).toHaveLength(1);
    await app.press("id:onboarding-stop");
    await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 15000 });
  }
});

test("the compact 720 x 560 surface keeps the rows, guide and one action reachable", async () => {
  const app = await open("./probes/onboarding/App.tsx", { platform: "macos", width: 720, height: 700 });
  await app.waitUntil(() => app.shows("id:guide-copy-1"), { timeout: 15000 });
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

  // The guide's copy control is reachable in the one body scroll surface.
  await app.scroll("id:onboarding-scroll", 400);
  await app.waitUntil(() => app.layout("id:guide-copy-1")?.clipped === false, { timeout: 10000 });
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
