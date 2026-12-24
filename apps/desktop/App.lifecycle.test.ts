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
  await app.waitUntil(() => app.texts().includes("未找到可用的驱动引擎"), { timeout: 15000 });
  await app.press("id:probe-single-ready");
  await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 15000 });
  await app.press("id:onboarding-rescan");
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
