import { expect, open, test } from "nsh/test";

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
  await app.press("id:probe-verified");
  await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 15000 });
  await app.press("id:onboarding-primary");
  await app.waitUntil(() => app.texts().includes("确认 DeepSeek 账号"), { timeout: 15000 });
  await app.press("id:onboarding-primary");
  await app.waitUntil(() => app.texts().includes("运行环境已就绪"), { timeout: 15000 });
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
