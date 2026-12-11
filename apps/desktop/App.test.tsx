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

const ACTIONS = ["检查更新", "重试完成更新", "重试撤回", "下载更新", "立即重启安装"] as const;

test("the update panel offers exactly one action and accepts its press", async () => {
  const app = await open("./App.tsx", DESKTOP);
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

test("mounts one production pet overlay that never takes focus", async () => {
  const app = await open("./App.tsx", DESKTOP);
  expect(app.windowIds()).toEqual(["console", "pet"]);
  const pet = app.window("pet").state();
  expect(pet).toMatchObject({ visible: true, focused: false });
  expect(app.texts()).toContain("Morning Star");
  expect(app.texts()).toContain("Console ready");
});

test("closing the console hides it without ending the app", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.window("console").pressClose();
  await app.wait(200);
  expect(app.window("console").state()).toMatchObject({ visible: false });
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
