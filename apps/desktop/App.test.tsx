import { expect, open, test } from "nsh/test";

// A desktop app headless, so the same lifecycle assertions hold on `nsh test`
// and on `nsh test App.test.tsx --target macos`.
const DESKTOP = { platform: "macos" } as const;
const NOT_MIGRATED = " 未迁移 / Not migrated";
const EXTERNAL_FIRST = " 外部优先接入 / External-first check:";
const NODE_EXTERNAL_DETAIL =
  "优先复用外部 Node 与 DSH；应用只检查，不安装或改动环境 / Reuses external Node and DSH; check only, never installs or mutates";


test("the console opens on the external-first onboarding start scene and keeps host status truthful", async () => {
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

  await app.press("id:shell-details");
  await app.waitUntil(() => app.texts().includes("Host ready"), { timeout: 15000 });
  const expanded = app.texts();
  expect(expanded).toContain("主机:NSH 已就绪");
  expect(expanded).toContain("宿主接入未完成 (Host integration incomplete)");
  expect(expanded).toContain("node-runtime iter-10" + EXTERNAL_FIRST + NODE_EXTERNAL_DETAIL);
  expect(expanded.some((text) => text.startsWith("sign-in iter-10" + EXTERNAL_FIRST))).toBe(true);
  expect(expanded.filter((text) => text.endsWith(NOT_MIGRATED))).toHaveLength(5);
  expect(expanded.join("\n")).not.toContain("I-000301");
});

const ACTIONS = ["检查更新", "重试完成更新", "重试撤回", "下载更新", "立即重启安装"] as const;

test("the update panel offers exactly one action and accepts its press", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.press("id:shell-details");
  // The hull scrolls on the native viewport: bring the update panel into
  // view, as a user would, before asserting and pressing it.
  await app.scroll("id:updates", 800);
  await app.waitUntil(
    () => {
      const texts = app.texts();
      return (
        texts.includes("更新 (Updates)") &&
        texts.some((text) => text.startsWith("当前 / Current:")) &&
        texts.some((text) => text.startsWith("锁定 / Lock:")) &&
        texts.some((text) => text.startsWith("更新:"))
      );
    },
    { timeout: 15000 },
  );
  // The environment decides the resting state (in the headless runner the
  // app has no data directory, so mount settlement waits for 重试完成更新);
  // exactly one action is offered either way.
  const actions = () => app.texts().filter((text) => (ACTIONS as readonly string[]).includes(text));
  expect(actions()).toHaveLength(1);
  await app.press("id:update-action");
  await app.waitUntil(() => app.texts().some((text) => text.startsWith("更新:")) && actions().length === 1, {
    timeout: 15000,
  });
});

test("the panel action drives a real controller through check, download and restart", async () => {
  const app = await open("./probes/update-action/App.tsx", DESKTOP);
  await app.scroll("id:updates", 800);
  await app.waitUntil(() => app.texts().some((text) => text.startsWith("更新:尚未检查")), { timeout: 15000 });
  await app.press("id:update-action");
  await app.waitUntil(() => app.texts().some((text) => text.startsWith("更新:发现新版本 0.2.0")), {
    timeout: 15000,
  });
  await app.press("id:update-action");
  await app.waitUntil(() => app.texts().some((text) => text.startsWith("更新:已下载并校验")), { timeout: 15000 });
  await app.press("id:update-action");
  await app.waitUntil(() => app.texts().some((text) => text.startsWith("更新:已提交安装")), { timeout: 15000 });
  // The restart committed: the panel is verifying and offers no action.
  expect(app.texts().some((text) => (ACTIONS as readonly string[]).includes(text))).toBe(false);
});

test("a non-onboarding console returns from Settings to the updates panel", async () => {
  const app = await open("./probes/update-action/App.tsx", DESKTOP);
  await app.waitUntil(() => app.shows("id:settings-open"), { timeout: 15000 });
  await app.press("id:settings-open");
  await app.waitUntil(() => app.shows("id:appearance-settings"), { timeout: 15000 });

  // The console toolbar stays in the Settings destination, so Settings never
  // traps a non-onboarding user away from the update controls.
  await app.press("id:shell-details");
  await app.scroll("id:updates", 800);
  await app.waitUntil(() => app.texts().some((text) => text.startsWith("更新:尚未检查")), { timeout: 15000 });
  await app.press("id:update-action");
  await app.waitUntil(() => app.texts().some((text) => text.startsWith("更新:发现新版本 0.2.0")), {
    timeout: 15000,
  });
});

test("a restored rollback stays visible in the update panel, honestly reported", async () => {
  const app = await open("./probes/update-panel/App.tsx", DESKTOP);
  const texts = app.texts();
  // The real rolled-back payload carries no version details after marker
  // removal: the line names the failed trial and the kept copy instead.
  expect(texts.some((text) => text.startsWith("回滚:试用更新失败") && text.includes("已回退"))).toBe(true);
  expect(texts.some((text) => text.includes("已恢复 / restored"))).toBe(true);
  expect(texts.some((text) => text.includes("失败副本 /tmp/mstar/updates/App.app.failed-1"))).toBe(true);
});

test("a pending snapshot stops claiming pending once the settle clears it", async () => {
  const app = await open("./probes/update-settle/App.tsx", DESKTOP);
  // The probe seeds the panel with the pending snapshot the controller
  // exposes while settlement runs: the line must be there before anything
  // settles, so the test cannot pass early against a stale snapshot.
  await app.waitUntil(
    () => app.texts().some((text) => text.startsWith("回滚:pending") && text.includes("helper 运行中")),
    { timeout: 15000 },
  );
  await app.press("id:settle-now");
  // completeUpdate() and the post-settle updateStatus() refresh have run.
  await app.waitUntil(() => app.texts().includes("settle-complete"), { timeout: 15000 });
  const texts = app.texts();
  expect(texts.some((text) => text.startsWith("回滚:pending"))).toBe(false);
  expect(texts.some((text) => text.includes("helper 运行中"))).toBe(false);
});

test("an install failure shows the withdrawal refusal beside it, with its retry", async () => {
  const app = await open("./probes/update-error/App.tsx", DESKTOP);
  const texts = app.texts();
  const line = texts.find((text) => text.startsWith("更新:失败")) ?? "";
  expect(line.includes("ERR_REPLACE_FAILED")).toBe(true);
  expect(line.includes("the bundle could not be replaced")).toBe(true);
  expect(line.includes("WITHDRAW_REFUSED")).toBe(true);
  expect(line.includes("the helper is wedged")).toBe(true);
  expect(texts).toContain("重试撤回");
});

test("the shortcut shows what the system answered, never a bare claim", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.press("id:shell-details");
  await app.waitUntil(
    () => app.texts().some((text) => text.startsWith("快捷键:") && text !== "快捷键:正在向系统注册"),
    { timeout: 15000 },
  );
  const line = app.texts().find((text) => text.startsWith("快捷键:")) ?? "";
  expect(["快捷键:已注册", "快捷键:不可用(系统拒绝或超时未响应)"]).toContain(line);
});

test("the login state is read from the system", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.press("id:shell-details");
  await app.waitUntil(
    () => app.texts().some((text) => text.startsWith("开机启动:") && text !== "开机启动:读取中"),
    { timeout: 15000 },
  );
  const line = app.texts().find((text) => text.startsWith("开机启动:")) ?? "";
  expect(["开机启动:已开启", "开机启动:已关闭", "开机启动:不可用"]).toContain(line);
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

test("the compact console shows the whole onboarding action above the footer", async () => {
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
  const app = await open("./App.tsx", DESKTOP);
  await app.press("id:shell-details");
  await app.waitUntil(() => app.shows("id:settings-open"), { timeout: 15000 });
  await app.press("id:settings-open");
  await app.waitUntil(() => app.shows("id:appearance-settings"), { timeout: 15000 });
  const texts = app.texts();
  expect(texts).toContain("深色 / Dark");
  expect(texts).toContain("晨星柔光 · Factory Soft");
  expect(texts).not.toContain("浅色");
  expect(texts).not.toContain("跟随系统");
  expect(app.storage()["factory-soft.appearance"]).toBeUndefined();

  await app.scroll("id:settings-panel", 800);
  await app.press("id:appearance-license-toggle");
  await app.waitUntil(
    () => app.texts().some((text) => text.includes("Copyright (c) 2026 DesignMe")),
    { timeout: 15000 },
  );
  expect(app.texts().some((text) => text.includes("Permission is hereby granted"))).toBe(true);
  expect(app.storage()["factory-soft.appearance"]).toBeUndefined();
});

test("opening Settings after scrolling the drawer keeps the title and first row visible", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.press("id:shell-details");
  await app.waitUntil(() => app.shows("id:settings-open"), { timeout: 15000 });
  await app.scroll("id:settings-panel", 100);
  await app.press("id:settings-open");
  await app.waitUntil(() => app.shows("id:appearance-settings"), { timeout: 15000 });
  const panel = app.layout("id:settings-panel");
  const title = app.layout("text:设置 (Settings)");
  const first = app.layout("id:appearance-default");
  expect(panel).not.toBeNull();
  expect(title).not.toBeNull();
  expect(first).not.toBeNull();
  expect(title!.clipped).toBe(false);
  expect(title!.y).toBeGreaterThanOrEqual(panel!.y);
  expect(first!.clipped).toBe(false);
  expect(first!.y + first!.height).toBeLessThanOrEqual(panel!.y + panel!.height);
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
