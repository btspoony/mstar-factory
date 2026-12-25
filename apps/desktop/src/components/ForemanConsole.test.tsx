import { expect, open, test, type App } from "nsh/test";

const ENTRY = "./ForemanConsole.test-entry.tsx";
const DESKTOP = { platform: "macos", width: 720, height: 560 } as const;
const FORBIDDEN_COPY = ["Agents Hub", "大脑", "Foreman 脑", "DSH", "Node.js"] as const;

function expectCleanCopy(texts: readonly string[]) {
  const joined = texts.join("\n");
  for (const word of FORBIDDEN_COPY) expect(joined).not.toContain(word);
}

async function ready() {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:workspace-empty"), { timeout: 15000 });
  return app;
}

async function createFactoryViaUi(app: App, name: string) {
  await app.press("id:new-factory");
  await app.waitUntil(() => app.shows("id:new-factory-input"), { timeout: 10000 });
  await app.paste("id:new-factory-input", { text: name });
  await app.press("id:new-factory-create");
  await app.waitUntil(() => app.texts().includes(name) && !app.shows("id:new-factory-input"), {
    timeout: 10000,
  });
}

test("empty state, model capsule and settings branch render inside 720 x 560 with clean copy", async () => {
  const app = await ready();
  expect(app.texts()).toContain("暂时还没有工厂。创建一个工厂后，就可以与 Foreman 开始协作。");
  const root = app.layout("id:foreman-console");
  expect(root?.width).toBe(720);
  expect(root?.height).toBe(560);
  expect(app.shows("id:new-factory")).toBe(true);
  expect(app.shows("id:model-capsule")).toBe(true);
  expect(app.shows("id:console-settings")).toBe(true);
  expect(app.texts()).toContain("Claude Code · 默认模型");
  expectCleanCopy(app.texts());

  await app.press("id:console-settings");
  await app.waitUntil(() => app.shows("id:appearance-settings"), { timeout: 10000 });
  expect(app.shows("id:settings-change-engine")).toBe(true);
  expect(app.shows("id:hub-scroll")).toBe(true);
  expect(app.shows("id:settings-model")).toBe(true);
  expect(app.texts()).toContain("模型偏好");
  expectCleanCopy(app.texts());

  await app.press("id:settings-back");
  await app.waitUntil(() => app.shows("id:model-capsule"), { timeout: 10000 });
  expect(app.shows("id:appearance-settings")).toBe(false);
});

test("model capsule and settings model entry open the drawer, load catalog and close cleanly", async () => {
  const app = await ready();
  await app.press("id:model-capsule");
  await app.waitUntil(() => app.shows("id:model-drawer"), { timeout: 10000 });
  await app.waitUntil(() => app.shows("id:model-option-openai-gpt-5.2-mini"), { timeout: 10000 });
  expect(app.texts()).toContain("驱动引擎：Claude Code · 完整模型目录");
  await app.press("id:model-option-openai-gpt-5.2-mini");
  await app.waitUntil(() => app.texts().includes("已选：gpt-5.2-mini"), { timeout: 10000 });
  await app.press("id:model-drawer-done");
  await app.waitUntil(() => !app.shows("id:model-drawer"), { timeout: 10000 });
  expect(app.texts()).toContain("Claude Code · gpt-5.2-mini");

  await app.press("id:console-settings");
  await app.waitUntil(() => app.shows("id:settings-model"), { timeout: 10000 });
  await app.press("id:settings-model");
  await app.waitUntil(() => app.shows("id:model-drawer"), { timeout: 10000 });
  expect(app.shows("id:model-option-claude-host-sonnet-managed")).toBe(true);
  await app.press("id:model-drawer-close");
  await app.waitUntil(() => !app.shows("id:model-drawer"), { timeout: 10000 });
  expectCleanCopy(app.texts());
});

test("+ 新建工厂 cancel and create flows update the roster and selection", async () => {
  const app = await ready();
  await app.press("id:new-factory");
  await app.waitUntil(() => app.shows("id:new-factory-input"), { timeout: 10000 });
  await app.paste("id:new-factory-input", { text: "不会保留" });
  await app.press("id:new-factory-cancel");
  await app.waitUntil(() => !app.shows("id:new-factory-input"), { timeout: 10000 });
  expect(app.texts()).not.toContain("不会保留");
  expect(app.shows("id:workspace-empty")).toBe(true);

  await createFactoryViaUi(app, "首个工厂");
  expect(app.shows("id:workspace-empty")).toBe(false);
  expect(app.texts()).toContain("还没有对话记录，给 Foreman 留言开始协作。");
  expectCleanCopy(app.texts());
});

test("streaming activity, cancel, attention filter and explicit alarm confirmation", async () => {
  const app = await ready();
  await createFactoryViaUi(app, "告警工厂");
  await createFactoryViaUi(app, "普通工厂");

  // Selected factory is the most recently created one; send a turn that streams and stays in flight.
  await app.paste("id:composer-input", { text: "整理变更" });
  await app.press("id:composer-send");
  await app.waitUntil(
    () => app.texts().includes("正在整理变更，稍等片刻。") && app.shows("id:composer-cancel"),
    { timeout: 10000 },
  );
  expect(app.shows("id:streaming-reply")).toBe(true);
  expect(app.shows("id:activity-toggle")).toBe(true);
  expect(app.count("id:activity-events")).toBe(0);
  // status: "failed" is info-only and never opens a decision prompt or an alarm.
  expect(app.shows("id:decision-prompt")).toBe(false);
  expect(app.texts()).not.toContain("待你确认");

  await app.press("id:activity-toggle");
  await app.waitUntil(() => app.shows("id:activity-events"), { timeout: 10000 });
  expect(app.texts()).toContain("状态：failed");
  expect(app.texts()).toContain("调用工具：list_files");
  expect(app.texts()).toContain("思考：先核对目录结构");

  await app.press("id:composer-cancel");
  await app.waitUntil(() => !app.shows("id:composer-cancel") && app.texts().includes("回复未完成"), {
    timeout: 10000,
  });
  expect(app.count("id:streaming-reply")).toBe(0);

  // Trigger a persisted alarm on the first factory and check 待我处理 filtering.
  await app.press("id:factory-row-factory-1");
  await app.waitUntil(() => app.texts().includes("告警工厂") && app.shows("id:composer-input"), {
    timeout: 10000,
  });
  await app.paste("id:composer-input", { text: "请处理这条告警" });
  await app.press("id:composer-send");
  await app.waitUntil(() => app.shows("id:decision-prompt"), { timeout: 10000 });
  expect(app.texts()).toContain("模型请求超时，需要确认已恢复");
  expect(app.texts()).toContain("确认已阅");
  expect(app.texts()).toContain("待你确认");

  await app.press("id:factory-row-factory-2");
  await app.waitUntil(() => app.count("id:decision-prompt") === 0, { timeout: 10000 });
  await app.press("id:attention-filter");
  await app.waitUntil(() => app.count("id:factory-row-factory-2") === 0, { timeout: 10000 });
  expect(app.count("id:factory-row-factory-1")).toBe(1);

  await app.press("id:factory-row-factory-1");
  await app.waitUntil(() => app.shows("id:decision-prompt"), { timeout: 10000 });
  expect(app.enabled("id:decision-confirm")).toBe(false);
  await app.press("id:decision-option-acknowledge");
  expect(app.enabled("id:decision-confirm")).toBe(true);
  await app.press("id:decision-confirm");
  await app.waitUntil(() => app.count("id:decision-prompt") === 0, { timeout: 10000 });
  expect(app.texts()).toContain("暂时没有待处理事项。");
  expectCleanCopy(app.texts());
});

test("a natural turn completion unlocks the composer and keeps the roster row reactive", async () => {
  const app = await ready();
  await createFactoryViaUi(app, "连续对话工厂");
  expect(app.count("id:factory-row-factory-1")).toBe(1);

  await app.paste("id:composer-input", { text: "请自然完成这轮回复" });
  await app.press("id:composer-send");
  await app.waitUntil(() => app.shows("id:conversation-foreman-2"), { timeout: 10000 });
  await app.waitUntil(() => app.shows("id:streaming-reply") === false, { timeout: 10000 });

  expect(app.texts()).toContain("已整理完成，可以继续留言。");
  expect(app.enabled("id:composer-input")).toBe(true);
  await app.paste("id:composer-input", { text: "继续下一句" });
  expect(app.enabled("id:composer-send")).toBe(true);
  expect(app.shows("id:composer-cancel")).toBe(false);
  // The roster row must stay mounted after send and turn completion.
  expect(app.count("id:factory-row-factory-1")).toBe(1);
  expect(app.shows("id:attention-empty")).toBe(false);
  expectCleanCopy(app.texts());
});

test("an immediately failing turn unlocks the composer and accepts a follow-up send", async () => {
  const app = await ready();
  await createFactoryViaUi(app, "立即失败工厂");
  expect(app.count("id:factory-row-factory-1")).toBe(1);

  await app.paste("id:composer-input", { text: "请立即失败这轮回复" });
  await app.press("id:composer-send");
  await app.waitUntil(
    () => app.shows("id:conversation-failed-2") && app.texts().includes("回复未完成"),
    { timeout: 10000 },
  );
  await app.waitUntil(
    () => app.enabled("id:composer-input") && !app.shows("id:composer-cancel"),
    { timeout: 10000 },
  );
  expect(app.shows("id:composer-pending")).toBe(false);
  expect(app.shows("id:streaming-reply")).toBe(false);

  await app.paste("id:composer-input", { text: "请自然完成后续回复" });
  expect(app.enabled("id:composer-send")).toBe(true);
  await app.press("id:composer-send");
  await app.waitUntil(() => app.shows("id:conversation-foreman-4"), { timeout: 10000 });
  expect(app.texts()).toContain("已整理完成，可以继续留言。");
  expect(app.shows("id:composer-cancel")).toBe(false);
  expectCleanCopy(app.texts());
});

test("createFactory returning null surfaces factory-error copy instead of failing silently", async () => {
  const app = await ready();
  await app.press("id:new-factory");
  await app.waitUntil(() => app.shows("id:new-factory-input"), { timeout: 10000 });
  await app.paste("id:new-factory-input", { text: "保存失败" });
  await app.press("id:new-factory-create");
  await app.waitUntil(() => app.shows("id:factory-error"), { timeout: 10000 });
  expect(app.texts()).toContain("暂时无法保存工厂，请稍后重试。");
  expect(app.count("id:factory-row-factory-1")).toBe(0);
});

test("confirming an alarm clears stale composer refusal and accepts a follow-up send", async () => {
  const app = await ready();
  await createFactoryViaUi(app, "告警解锁工厂");

  await app.paste("id:composer-input", { text: "请处理这条告警" });
  await app.press("id:composer-send");
  await app.waitUntil(
    () =>
      app.shows("id:decision-prompt") &&
      app.shows("id:composer-refusal") &&
      app.layout("id:decision-option-acknowledge")?.clipped === false,
    { timeout: 10000 },
  );
  expect(app.texts().join("\n")).toContain("发送被拒绝:");
  expect(app.texts().join("\n")).toContain("会话已锁定，请先处理告警");

  await app.press("id:decision-option-acknowledge");
  await app.waitUntil(() => app.enabled("id:decision-confirm"), { timeout: 10000 });
  await app.press("id:decision-confirm");
  await app.waitUntil(
    () => app.count("id:decision-prompt") === 0 && !app.shows("id:composer-refusal"),
    { timeout: 10000 },
  );
  expect(app.enabled("id:composer-input")).toBe(true);

  await app.clear("id:composer-input");
  await app.paste("id:composer-input", { text: "请自然完成后续回复" });
  await app.press("id:composer-send");
  await app.waitUntil(() => app.texts().includes("已整理完成，可以继续留言。"), { timeout: 10000 });
  expect(app.shows("id:composer-refusal")).toBe(false);
  expectCleanCopy(app.texts());
});

test("engine alert opens settings and settings-change-engine opens the in-settings switcher; back preserves engine", async () => {
  const app = await ready();
  expect(app.shows("id:engine-alert")).toBe(true);
  expect(app.texts()).toContain(
    "已保存的驱动引擎「Claude Code」当前不可用，请在设置中更换驱动引擎或重新登录。",
  );
  expectCleanCopy(app.texts());

  await app.press("id:engine-alert-settings");
  await app.waitUntil(() => app.shows("id:settings-change-engine"), { timeout: 10000 });
  expect(app.shows("id:settings-view")).toBe(true);

  await app.press("id:settings-change-engine");
  await app.waitUntil(() => app.shows("id:engine-switcher-row-dsh"), { timeout: 10000 });
  expect(app.shows("id:engine-switcher")).toBe(true);
  expect(app.shows("id:onboarding")).toBe(false);
  expectCleanCopy(app.texts());

  await app.press("id:engine-switcher-back");
  await app.waitUntil(() => !app.shows("id:engine-switcher"), { timeout: 10000 });
  expect(app.shows("id:settings-view")).toBe(true);
  expect(app.shows("id:onboarding")).toBe(false);
  expect(app.layout("id:settings-engine-name") !== null).toBe(true);
  expect(app.texts()).toContain("Claude Code");
  expectCleanCopy(app.texts());
});

test("in-settings switcher applies a ready engine through onApplyEngine and stays in settings", async () => {
  const app = await ready();
  await app.press("id:console-settings");
  await app.waitUntil(() => app.shows("id:settings-change-engine"), { timeout: 10000 });
  await app.press("id:settings-change-engine");
  await app.waitUntil(() => app.shows("id:engine-switcher-row-dsh"), { timeout: 10000 });

  await app.press("id:engine-switcher-row-dsh");
  await app.waitUntil(
    () =>
      app.accessibility("id:engine-switcher-row-dsh")?.label === "DeepSeek Harness：已就绪" &&
      app.enabled("id:engine-switcher-apply"),
    { timeout: 10000 },
  );
  await app.press("id:engine-switcher-apply");
  await app.waitUntil(
    () => !app.shows("id:engine-switcher") && app.shows("id:settings-view"),
    { timeout: 10000 },
  );
  expect(app.texts()).toContain("DeepSeek Harness · 默认模型");
  expect(app.shows("id:onboarding")).toBe(false);
  expectCleanCopy(app.texts());
});

test("switching the Hub through null to a new engine drops previous activity rows", async () => {
  const app = await ready();
  await createFactoryViaUi(app, "切换活动工厂");
  await app.paste("id:composer-input", { text: "整理变更" });
  await app.press("id:composer-send");
  await app.waitUntil(() => app.shows("id:activity-toggle"), { timeout: 10000 });
  await app.press("id:activity-toggle");
  await app.waitUntil(() => app.shows("id:activity-events"), { timeout: 10000 });
  expect(app.texts()).toContain("思考：先核对目录结构");
  expect(app.texts()).toContain("调用工具：list_files");

  await app.press("id:console-settings");
  await app.waitUntil(() => app.shows("id:settings-change-engine"), { timeout: 10000 });
  await app.press("id:settings-change-engine");
  await app.waitUntil(() => app.shows("id:engine-switcher-row-dsh"), { timeout: 10000 });
  await app.press("id:engine-switcher-row-dsh");
  await app.waitUntil(() => app.enabled("id:engine-switcher-apply"), { timeout: 10000 });
  await app.press("id:engine-switcher-apply");
  await app.waitUntil(
    () => !app.shows("id:engine-switcher") && app.shows("id:settings-view"),
    { timeout: 10000 },
  );
  await app.press("id:settings-back");

  await app.waitUntil(() => app.shows("id:factory-row-factory-1"), { timeout: 10000 });
  expect(app.shows("id:activity-toggle")).toBe(false);
  expect(app.shows("id:activity-events")).toBe(false);
  expect(app.texts()).not.toContain("思考：先核对目录结构");
  expect(app.texts()).not.toContain("调用工具：list_files");
  expectCleanCopy(app.texts());
});

test("header buttons open the repo mount and worker overlays with the live hub and selected factory", async () => {
  const app = await ready();
  expect(app.shows("id:repo-mount-open")).toBe(true);
  expect(app.shows("id:worker-panel-open")).toBe(true);

  await app.press("id:repo-mount-open");
  await app.waitUntil(() => app.shows("id:repo-mount-panel"), { timeout: 10000 });
  expect(app.layout("id:foreman-console")).toMatchObject({ width: 720, height: 560 });
  await app.paste("id:repo-path-input", { text: "/tmp/console-repo" });
  await app.press("id:repo-attach");
  await app.waitUntil(() => app.shows("id:repo-row-repo_console"), { timeout: 10000 });
  expect(app.texts()).toContain("已忽略 .mstar/");
  await app.press("id:repo-panel-close");
  await app.waitUntil(() => !app.shows("id:repo-mount-panel"), { timeout: 10000 });

  await createFactoryViaUi(app, "Worker 工厂");
  await app.press("id:worker-panel-open");
  await app.waitUntil(() => app.shows("id:worker-row-wk-1"), { timeout: 10000 });
  expect(app.texts()).toContain("console-worker");
  expect(app.texts()).toContain("working");
  expectCleanCopy(app.texts());
  await app.press("id:worker-panel-close");
  await app.waitUntil(() => !app.shows("id:worker-panel"), { timeout: 10000 });
});

test("a global alarm with no factory renders a row and its confirm button clears it", async () => {
  const app = await ready();
  await createFactoryViaUi(app, "全局告警工厂");

  await app.paste("id:composer-input", { text: "触发全局告警" });
  await app.press("id:composer-send");
  await app.waitUntil(() => app.shows("id:global-alarm"), { timeout: 10000 });
  expect(app.texts()).toContain("重启恢复未完成，需要确认状态");
  expect(app.shows("id:global-alarm-ack")).toBe(true);

  await app.press("id:global-alarm-ack");
  await app.waitUntil(() => !app.shows("id:global-alarm"), { timeout: 10000 });
  expect(app.shows("id:decision-prompt")).toBe(false);
  expectCleanCopy(app.texts());
});
