import { expect, open, test } from "nsh/test";

// A desktop app headless, so the same lifecycle assertions hold on `nsh test`
// and on `nsh test App.test.tsx --target macos`.
const DESKTOP = { platform: "macos" } as const;
const NOT_MIGRATED = " 未迁移 / Not migrated";
const HOST_PENDING = " 待宿主接入 / Host pending:";
const NODE_RUNTIME_DETAIL =
  "CLI 运行期已就绪;应用内安装/引导待接入 / CLI runtime ready; in-app install/onboarding pending";

test("the hull reports a ready host and names every pending runtime slice", async () => {
  const app = await open("./App.tsx", DESKTOP);
  const texts = app.texts();
  expect(texts).toContain("Host ready");
  expect(texts).toContain("主机:NSH 已就绪");
  expect(texts).toContain("宿主接入未完成 (Host integration incomplete)");
  expect(texts).toContain("node-runtime I-000301" + HOST_PENDING + NODE_RUNTIME_DETAIL);
  expect(texts).toContain("sign-in I-000301" + NOT_MIGRATED);
  expect(texts.filter((text) => text.endsWith(NOT_MIGRATED))).toHaveLength(6);
  expect(texts.filter((text) => text.includes(HOST_PENDING))).toHaveLength(1);
  expect(texts.join("\n")).not.toMatch(/hub|connect|online/i);
});

test("the console shows the update panel with its check action and version lines", async () => {
  const app = await open("./App.tsx", DESKTOP);
  const texts = app.texts();
  expect(texts).toContain("更新 (Updates)");
  expect(texts.some((text) => text.startsWith("当前 / Current:"))).toBe(true);
  expect(texts.some((text) => text.startsWith("锁定 / Lock:"))).toBe(true);
  await app.waitUntil(() => app.texts().some((text) => text.startsWith("更新:")), { timeout: 15000 });
});

test("the shortcut shows what the system answered, never a bare claim", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.waitUntil(
    () => app.texts().some((text) => text.startsWith("快捷键:") && text !== "快捷键:正在向系统注册"),
    { timeout: 15000 },
  );
  const line = app.texts().find((text) => text.startsWith("快捷键:")) ?? "";
  expect(["快捷键:已注册", "快捷键:不可用(系统拒绝或超时未响应)"]).toContain(line);
});

test("the login state is read from the system", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.waitUntil(
    () => app.texts().some((text) => text.startsWith("开机启动:") && text !== "开机启动:读取中"),
    { timeout: 15000 },
  );
  const line = app.texts().find((text) => text.startsWith("开机启动:")) ?? "";
  expect(["开机启动:已开启", "开机启动:已关闭", "开机启动:不可用"]).toContain(line);
});

test("closing the console hides it without ending the app", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.window("console").pressClose();
  await app.wait(200);
  expect(app.window("console").state()).toMatchObject({ visible: false });
  expect(app.windowIds()).toEqual(["console"]);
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
