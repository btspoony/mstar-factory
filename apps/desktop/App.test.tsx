import { expect, open, test } from "nsh/test";

// A desktop app headless, so the same lifecycle assertions hold on `nsh test`
// and on `nsh test App.test.tsx --target macos`.
const DESKTOP = { platform: "macos" } as const;

test("the console opens on the external-first onboarding start scene", async () => {
  const app = await open("./App.tsx", DESKTOP);
  const texts = app.texts();
  expect(texts).toContain("连接你的 Foreman");
  expect(texts).toContain("环境");
  expect(texts).toContain("账号");
  expect(texts).toContain("完成");
  expect(texts).toContain("检查已有环境");
  // The start scene may negate installation; it must never offer, claim or simulate one.
  const installClaims = texts
    .join("\n")
    .replaceAll("不会安装", "")
    .replaceAll("不安装", "")
    .replaceAll("无需安装", "")
    .replaceAll("未安装", "");
  expect(installClaims).not.toContain("安装");
  expect(texts).not.toContain("登录");
  expect(texts.join("\n")).not.toContain("in-app install/onboarding pending");
  // Before setup completes, no Settings, update, host-status or Hub surface renders.
  expect(app.shows("id:appearance-settings")).toBe(false);
  expect(app.shows("id:updates")).toBe(false);
  expect(app.shows("id:hub-settings")).toBe(false);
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

test("closing the console hides it without ending the app", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.window("console").pressClose();
  await app.wait(200);
  expect(app.window("console").state()).toMatchObject({ visible: false });
  expect(app.windowIds()).toEqual(["console", "pet"]);
});

test("the deterministic onboarding probe walks the r3 journey with one primary action per state", async () => {
  const app = await open("./probes/onboarding/App.tsx", DESKTOP);
  const primaryLabels = [
    "检查已有环境",
    "重新检查",
    "查看终端指引",
    "检查账号",
    "重新检查账号",
    "完成设置",
  ] as const;
  const countPrimary = () => app.texts().filter((text) => (primaryLabels as readonly string[]).includes(text));
  const countStop = () => app.texts().filter((text) => text === "停止检查");

  await app.waitUntil(() => app.texts().includes("连接你的 Foreman"), { timeout: 15000 });
  expect(countPrimary()).toHaveLength(1);

  await app.press("id:probe-hold-check");
  await app.press("id:onboarding-primary");
  await app.waitUntil(() => app.texts().includes("正在检查环境"), { timeout: 15000 });
  expect(countPrimary()).toHaveLength(0);
  expect(countStop()).toHaveLength(1);
  await app.press("id:onboarding-stop");
  await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 15000 });
  expect(countPrimary()).toHaveLength(1);
  expect(countStop()).toHaveLength(0);

  await app.press("id:probe-outcome-missing");
  await app.press("id:onboarding-primary");
  await app.waitUntil(() => app.texts().includes("需要配置运行环境"), { timeout: 15000 });
  expect(countPrimary()).toHaveLength(1);
  await app.press("id:onboarding-primary");
  await app.waitUntil(() => app.texts().includes("在终端中准备环境"), { timeout: 15000 });
  expect(app.texts().some((text) => text.includes("command -v node; command -v dsh"))).toBe(true);

  await app.press("id:probe-outcome-incompatible");
  await app.press("id:onboarding-primary");
  await app.waitUntil(() => app.texts().includes("当前环境不匹配"), { timeout: 15000 });
  expect(countPrimary()).toHaveLength(1);

  await app.press("id:probe-outcome-happy");
  await app.press("id:onboarding-primary");
  await app.waitUntil(() => app.texts().includes("确认 DeepSeek 账号"), { timeout: 15000 });
  expect(app.texts().some((text) => text.includes("对话和工单尚未开放"))).toBe(false);
  await app.press("id:onboarding-primary");
  await app.waitUntil(() => app.texts().includes("本次检查通过"), { timeout: 15000 });
  expect(countPrimary()).toHaveLength(1);
  await app.press("id:onboarding-primary");
  await app.waitUntil(() => app.texts().includes("已完成设置"), { timeout: 15000 });
  expect(app.texts().some((text) => text.includes("对话和工单尚未开放"))).toBe(true);
  expect(app.texts().join("\n")).not.toMatch(/预览|重播|preview|replay/i);
});

test("the real App starts a bounded environment check and keeps its live state after hiding", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.waitUntil(() => app.texts().includes("检查已有环境"), { timeout: 15000 });
  await app.press("id:onboarding-primary");
  await app.waitUntil(
    () =>
      app.texts().includes("正在检查环境") ||
      app.texts().includes("暂时无法验证") ||
      app.texts().includes("当前环境未验证") ||
      app.texts().includes("需要配置运行环境") ||
      app.texts().includes("确认 DeepSeek 账号"),
    { timeout: 15000 },
  );
  if (app.texts().includes("正在检查环境")) {
    expect(app.texts().filter((text) => text === "停止检查")).toHaveLength(1);
    await app.press("id:onboarding-stop");
    await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 15000 });
  }
  // Reopen is headless-only; the lifecycle suite carries that assertion.
  await app.window("console").pressClose();
  expect(app.window("console").state()).toMatchObject({ visible: false });
});

test("the compact console shows the whole onboarding action inside the window", async () => {
  const app = await open("./App.tsx", { platform: "macos", width: 720, height: 560 });
  await app.waitUntil(() => app.shows("id:onboarding-primary"), { timeout: 15000 });
  const root = app.layout("id:onboarding");
  const actions = app.layout("id:onboarding-actions");
  const primary = app.layout("id:onboarding-primary");
  const disclosure = app.layout("id:onboarding-disclosure");
  expect(root).not.toBeNull();
  expect(actions).not.toBeNull();
  expect(primary).not.toBeNull();
  expect(disclosure).not.toBeNull();
  expect(app.window("console").state()?.contentBounds.size.width).toBe(720);
  expect(app.window("console").state()?.contentBounds.size.height).toBe(560);

  const bottom = root!.y + root!.height;
  expect(primary!.clipped).toBe(false);
  expect(disclosure!.clipped).toBe(false);
  expect(actions!.clipped).toBe(false);
  expect(actions!.y >= disclosure!.y + disclosure!.height).toBe(true);
  expect(bottom - (primary!.y + primary!.height) >= 8).toBe(true);
  expect(bottom - (disclosure!.y + disclosure!.height) >= 4).toBe(true);

  await app.press("id:onboarding-disclosure");
  await app.waitUntil(() => app.texts().some((text) => text.startsWith("▾ 会检查什么")), { timeout: 10000 });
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
  await app.window("console").pressClose();
  expect(app.window("console").state()).toMatchObject({ visible: false });
  await app.press("id:pet-worker");
  await app.waitUntil(() => app.window("console").state()?.visible === true, { timeout: 15000 });
  expect(app.texts()).toContain("检查已有环境");
  expect(app.shows("id:appearance-settings")).toBe(false);
  expect(app.window("pet").state()).toMatchObject({ focused: false });
});

test("dragging the Pet worker does not open the console", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.window("console").pressClose();
  await app.drag("id:pet-worker", { x: 28, y: 20 });
  await app.wait(150);
  expect(app.window("console").state()).toMatchObject({ visible: false });
  expect(app.shows("id:appearance-settings")).toBe(false);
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
