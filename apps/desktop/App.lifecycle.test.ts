import { expect, open, test } from "nsh/test";

// Reading whether the app quit is headless-only, so the process-lifecycle
// assertions live here rather than in App.test.tsx.
const DESKTOP = { platform: "macos" } as const;

test("closing the console hides it, the app keeps running, and reopen shows it", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.window("console").pressClose();
  await app.wait(200);
  expect(app.window("console").state()).toMatchObject({ visible: false });
  expect(app.quit()).toBe(false);
  await app.reopen();
  expect(app.window("console").state()).toMatchObject({ visible: true });
});

test("reopening the real App keeps a live onboarding check and one stop action", async () => {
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
  await app.window("console").pressClose();
  await app.wait(200);
  expect(app.window("console").state()).toMatchObject({ visible: false });
  expect(app.quit()).toBe(false);
  await app.reopen();
  expect(app.window("console").state()).toMatchObject({ visible: true });
  // Reopen never resets navigation back to the start scene.
  expect(app.texts()).not.toContain("检查已有环境");
  expect(
    app.texts().some((text) =>
      ["正在检查环境", "暂时无法验证", "当前环境未验证", "需要配置运行环境", "确认 DeepSeek 账号"].includes(text),
    ),
  ).toBe(true);
  if (app.texts().includes("正在检查环境")) {
    expect(app.texts().filter((text) => text === "停止检查")).toHaveLength(1);
    await app.press("id:onboarding-stop");
    await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 15000 });
  }
});

test("the hide control hides the console without ending the app", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.press("id:hide");
  await app.wait(200);
  expect(app.window("console").state()).toMatchObject({ visible: false });
  expect(app.quit()).toBe(false);
});

test("hiding and reopening during an onboarding check keeps the live check without duplicating actions", async () => {
  const app = await open("./probes/onboarding/App.tsx", DESKTOP);
  await app.waitUntil(() => app.texts().includes("检查已有环境"), { timeout: 15000 });
  await app.press("id:probe-hold-check");
  await app.press("id:onboarding-primary");
  await app.waitUntil(() => app.texts().includes("正在检查环境"), { timeout: 15000 });
  await app.window("console").pressClose();
  await app.wait(200);
  expect(app.window("console").state()).toMatchObject({ visible: false });
  expect(app.quit()).toBe(false);
  await app.reopen();
  expect(app.window("console").state()).toMatchObject({ visible: true });
  expect(app.texts()).toContain("正在检查环境");
  expect(app.texts().filter((text) => text === "停止检查")).toHaveLength(1);
  expect(app.texts().filter((text) => text === "检查已有环境")).toHaveLength(0);
});

test("the quit control ends the app, as the tray's Quit does", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.press("id:quit");
  expect(app.quit()).toBe(true);
});

test("without the application capability quit is refused", async () => {
  const app = await open("./probes/no-application/App.tsx", DESKTOP);
  await app.press("id:quit");
  await app.wait(200);
  expect(app.quit()).toBe(false);
  expect(app.windowIds()).toEqual(["console"]);
});
