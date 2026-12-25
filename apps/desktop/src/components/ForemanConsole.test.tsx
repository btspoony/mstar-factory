import { expect, open, test, type App } from "nsh/test";

const ENTRY = "./ForemanConsole.test-entry.tsx";
const WIDE = { platform: "macos", width: 1360, height: 860 } as const;
const NARROW = { platform: "macos", width: 720, height: 560 } as const;
const FORBIDDEN_COPY = [
  "Agents Hub",
  "大脑",
  "Foreman 脑",
  "designme.dev",
  "hc --keep",
  "/skill:",
] as const;

function expectCleanCopy(texts: readonly string[]) {
  const joined = texts.join("\n");
  for (const word of FORBIDDEN_COPY) expect(joined).not.toContain(word);
}

async function openWide() {
  const app = await open(ENTRY, WIDE);
  await app.waitUntil(() => app.shows("id:v3-topbar") && app.shows("id:canvas-stage"), {
    timeout: 15000,
  });
  return app;
}

async function openNarrow() {
  const app = await open(ENTRY, NARROW);
  await app.waitUntil(() => app.shows("id:v3-topbar") && app.shows("id:narrow-banner"), {
    timeout: 15000,
  });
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

test("Layout 3a wide renders Canvas and collapsible Hub Assistant side by side with clean copy", async () => {
  const app = await openWide();
  const root = app.layout("id:foreman-console");
  expect(root?.width).toBe(1360);
  expect(root?.height).toBe(860);
  // C1: console must never collapse 1360x860 to 1360x560 via onMeasureContent(560).
  expect(app.shows("id:measure-560-seen")).toBe(false);
  expect(app.shows("id:narrow-banner")).toBe(false);
  expect(app.shows("id:canvas-stage")).toBe(true);
  expect(app.shows("id:hub-assistant-panel")).toBe(true);
  expect(app.shows("id:canvas-empty")).toBe(true);
  expect(app.shows("id:canvas-pet-bubble")).toBe(true);
  expect(app.shows("id:toggle-hub-btn")).toBe(true);
  expect(app.texts()).toContain("Mstar Factory · 注意力总控台");
  expect(app.texts()).toContain("小星");
  expectCleanCopy(app.texts());

  const canvasBox = app.layout("id:canvas-stage");
  const hubBox = app.layout("id:hub-assistant-panel");
  expect(canvasBox).not.toBeNull();
  expect(hubBox).not.toBeNull();
  expect(hubBox!.x).toBeGreaterThanOrEqual(canvasBox!.x + canvasBox!.width - 2);

  // Collapse and re-expand the right-hand Hub Assistant panel.
  await app.press("id:toggle-hub-btn");
  await app.waitUntil(() => !app.shows("id:hub-assistant-panel"), { timeout: 10000 });
  expect(app.texts()).toContain("展开 小星");
  await app.press("id:toggle-hub-btn");
  await app.waitUntil(() => app.shows("id:hub-assistant-panel"), { timeout: 10000 });
  expect(app.texts()).toContain("收起 小星");

  // Context handoff modal uses real hub.handoffHeader bytes.
  await app.press("id:assistant-context-pill");
  await app.waitUntil(() => app.shows("id:context-handoff-modal"), { timeout: 10000 });
  await app.press("id:context-modal-close");
  await app.waitUntil(() => !app.shows("id:context-handoff-modal"), { timeout: 10000 });
  expectCleanCopy(app.texts());
});

test("narrow 720 x 560 shows banner and cleanly switches single-pane Canvas and Hub Assistant", async () => {
  const app = await openNarrow();
  const root = app.layout("id:foreman-console");
  expect(root?.width).toBe(720);
  expect(root?.height).toBe(560);
  expect(app.texts()).toContain(
    "窄屏模式：已平滑折叠为单主区，可切换画布 / 模板 / 清单 / 设置 / 总助理。",
  );
  expect(app.shows("id:canvas-stage")).toBe(true);
  expect(app.shows("id:hub-assistant-panel")).toBe(false);

  // Expand Hub Assistant in single-pane mode; Canvas is hidden cleanly with zero overlap.
  await app.press("id:toggle-hub-btn");
  await app.waitUntil(() => app.shows("id:hub-assistant-panel"), { timeout: 10000 });
  expect(app.shows("id:canvas-stage")).toBe(false);

  // Switching to Templates tab collapses Hub overlay and shows the 4-card template view.
  await app.press("id:nav-tab-templates");
  await app.waitUntil(() => app.shows("id:work-templates-view"), { timeout: 10000 });
  expect(app.shows("id:hub-assistant-panel")).toBe(false);
  expectCleanCopy(app.texts());
});

test("all 4 tabs work seamlessly and Work Templates keeps 12 leaf roles collapsed by default", async () => {
  const app = await openWide();
  expect(app.shows("id:canvas-stage")).toBe(true);

  await app.press("id:nav-tab-templates");
  await app.waitUntil(() => app.shows("id:work-templates-view"), { timeout: 10000 });
  expect(app.shows("id:role-card-foreman")).toBe(true);
  expect(app.shows("id:role-card-pm")).toBe(true);
  expect(app.shows("id:role-card-mgr")).toBe(true);
  expect(app.shows("id:role-card-drt")).toBe(true);
  expect(app.shows("id:advanced-roles-list")).toBe(false);
  await app.press("id:toggle-advanced-roles");
  await app.waitUntil(() => app.shows("id:advanced-roles-list"), { timeout: 10000 });
  expectCleanCopy(app.texts());

  await app.press("id:nav-tab-list");
  await app.waitUntil(() => app.shows("id:list-fallback-view"), { timeout: 10000 });
  expectCleanCopy(app.texts());

  await app.press("id:nav-tab-settings");
  await app.waitUntil(() => app.shows("id:hub-settings-view"), { timeout: 10000 });
  expect(app.shows("id:settings-persona-card")).toBe(true);
  expectCleanCopy(app.texts());

  await app.press("id:nav-tab-canvas");
  await app.waitUntil(() => app.shows("id:canvas-stage"), { timeout: 10000 });
});

test("create factory flow updates Canvas cluster and Mind card; cancel and error states behave cleanly", async () => {
  const app = await openWide();
  await app.press("id:new-factory");
  await app.waitUntil(() => app.shows("id:new-factory-input"), { timeout: 10000 });
  await app.paste("id:new-factory-input", { text: "不会保留" });
  await app.press("id:new-factory-cancel");
  await app.waitUntil(() => !app.shows("id:new-factory-input"), { timeout: 10000 });
  expect(app.shows("id:canvas-empty")).toBe(true);

  await app.press("id:new-factory");
  await app.waitUntil(() => app.shows("id:new-factory-input"), { timeout: 10000 });
  await app.paste("id:new-factory-input", { text: "保存失败" });
  await app.press("id:new-factory-create");
  await app.waitUntil(() => app.shows("id:factory-error"), { timeout: 10000 });
  expect(app.texts()).toContain("暂时无法保存工厂，请稍后重试。");

  await app.clear("id:new-factory-input");
  await app.paste("id:new-factory-input", { text: "首个工厂" });
  await app.press("id:new-factory-create");
  await app.waitUntil(() => app.shows("id:node-mind-factory-1"), { timeout: 10000 });
  expect(app.shows("id:canvas-empty")).toBe(false);
  expect(app.texts()).toContain("首个工厂");
  expectCleanCopy(app.texts());
});

test("inline rename in Hub Assistant syncs toggle button, Pet sentinel bubble, and settings tab", async () => {
  const app = await openWide();
  await app.press("id:assistant-rename-trigger");
  await app.waitUntil(() => app.shows("id:assistant-rename-input"), { timeout: 10000 });
  await app.clear("id:assistant-rename-input");
  await app.paste("id:assistant-rename-input", { text: "阿明" });
  await app.press("id:assistant-rename-save");
  await app.waitUntil(
    () =>
      app.texts().includes("收起 阿明") &&
      app.texts().some((text) => text.startsWith("阿明：")),
    { timeout: 10000 },
  );
  expect(app.texts()).toContain("阿明");

  await app.press("id:nav-tab-settings");
  await app.waitUntil(() => app.shows("id:hub-settings-view"), { timeout: 10000 });
  expect(app.texts().join("\n")).toContain("阿明");
  expectCleanCopy(app.texts());
});

test("alarm creates L2 card with ZERO preselection and confirming clears badge and bubble", async () => {
  const app = await openWide();
  await createFactoryViaUi(app, "告警工厂");

  await app.paste("id:hub-composer-input", { text: "请处理这条告警" });
  await app.press("id:hub-composer-send");
  await app.waitUntil(() => app.shows("id:l2-card-alarm-1"), { timeout: 10000 });
  expect(app.texts()).toContain("告警工厂：模型请求超时，需要确认已恢复");
  expect(app.texts().some((text) => text.includes("1 项待拍板"))).toBe(true);

  // Confirm button starts disabled because L2 enforces ZERO preselection.
  expect(app.enabled("id:l2-confirm-alarm-1")).toBe(false);
  await app.press("id:l2-option-alarm-1-acknowledge");
  await app.waitUntil(() => app.enabled("id:l2-confirm-alarm-1"), { timeout: 10000 });
  await app.press("id:l2-confirm-alarm-1");

  // W1 + W2: resolved L2 card stays visible in session timeline with honest disconnected notice.
  await app.waitUntil(() => app.shows("id:l2-record-alarm-1"), { timeout: 10000 });
  const recordText = app.texts().join("\n");
  expect(recordText).toContain("✓ 已记录拍板");
  expect(recordText).toContain("MStar View 决策回写桥接尚未接入");
  expect(recordText).not.toContain("已记录至 owner-decisions.md");
  expect(app.texts().some((text) => text.includes("无待拍板"))).toBe(true);
  expectCleanCopy(app.texts());
});

test("refused composer send preserves draft text instead of discarding it", async () => {
  const app = await openWide();
  await createFactoryViaUi(app, "草稿保留工厂");

  await app.paste("id:hub-composer-input", { text: "模拟拒绝保留这段草稿" });
  await app.waitUntil(() => app.enabled("id:hub-composer-send"), { timeout: 10000 });
  await app.press("id:hub-composer-send");

  await app.waitUntil(
    () => app.texts().includes("工厂正在处理上一条消息，请稍后再试"),
    { timeout: 10000 },
  );
  // W3: draft stays intact so the Send button remains enabled and the text is not lost.
  expect(app.enabled("id:hub-composer-send")).toBe(true);
  expect(app.value("id:hub-composer-input")).toBe("模拟拒绝保留这段草稿");
});

test("clicking composer-cancel during an in-flight turn calls cancelTurn and re-enables the composer", async () => {
  const app = await openWide();
  await createFactoryViaUi(app, "取消测试工厂");

  await app.paste("id:hub-composer-input", { text: "保持运行测试取消" });
  await app.waitUntil(() => app.enabled("id:hub-composer-send"), { timeout: 10000 });
  await app.press("id:hub-composer-send");

  await app.waitUntil(() => app.shows("id:composer-cancel"), { timeout: 10000 });
  expect(app.texts()).toContain("已提交至 Foreman 会话");
  expect(app.texts()).toContain("停止生成");
  expect(app.enabled("id:hub-composer-send")).toBe(false);

  await app.press("id:composer-cancel");
  await app.waitUntil(() => !app.shows("id:composer-cancel"), { timeout: 10000 });
  await app.waitUntil(
    () => app.texts().join("\n").includes("本轮回复未完成"),
    { timeout: 10000 },
  );

  await app.paste("id:hub-composer-input", { text: "取消后继续发送" });
  await app.waitUntil(() => app.enabled("id:hub-composer-send"), { timeout: 10000 });
  expectCleanCopy(app.texts());
});

test("rejected cancelTurn surfaces failure notice and keeps stop button available", async () => {
  const app = await openWide();
  await createFactoryViaUi(app, "取消失败工厂");

  await app.paste("id:hub-composer-input", { text: "模拟取消失败" });
  await app.waitUntil(() => app.enabled("id:hub-composer-send"), { timeout: 10000 });
  await app.press("id:hub-composer-send");

  await app.waitUntil(() => app.shows("id:composer-cancel"), { timeout: 10000 });
  await app.press("id:composer-cancel");
  await app.waitUntil(
    () => app.texts().includes("停止生成失败，请稍后重试"),
    { timeout: 10000 },
  );
  expect(app.shows("id:composer-cancel")).toBe(true);
  expect(app.enabled("id:hub-composer-send")).toBe(false);
  expectCleanCopy(app.texts());
});

test("node brief drawer docks right of Canvas in 1360x860, Escape closes modal before drawer, and Mind tab opens cleanly", async () => {
  const app = await openWide();
  await createFactoryViaUi(app, "抽屉工厂");
  await app.waitUntil(() => app.shows("id:node-factory-1:wk-1"), { timeout: 10000 });

  await app.press("id:node-factory-1:wk-1");
  await app.waitUntil(() => app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  expect(app.texts()).toContain("节点简报");
  expect(app.texts()).toContain("console-worker");

  // C2: drawer must dock horizontally to the right of CanvasStage, not stack below it.
  const canvasBox = app.layout("id:canvas-stage");
  const drawerBox = app.layout("id:node-inspector-drawer");
  expect(canvasBox).not.toBeNull();
  expect(drawerBox).not.toBeNull();
  expect(drawerBox!.x).toBeGreaterThanOrEqual(canvasBox!.x + canvasBox!.width - 2);
  expect(Math.abs(drawerBox!.y - canvasBox!.y)).toBeLessThanOrEqual(2);
  expect(drawerBox!.width).toBeGreaterThanOrEqual(350);

  // W9: Escape closes only the topmost ContextHandoffModal while keeping the drawer open.
  await app.press("id:assistant-context-pill");
  await app.waitUntil(() => app.shows("id:context-handoff-modal"), { timeout: 10000 });
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:context-handoff-modal"), { timeout: 10000 });
  expect(app.shows("id:node-inspector-drawer")).toBe(true);

  // Trigger Herdr takeover V2 port honest notice.
  await app.press("id:brief-takeover-herdr");
  await app.waitUntil(() => app.shows("id:inspector-action-notice"), { timeout: 10000 });
  expect(app.texts().join("\n")).toContain("Herdr 终端接管桥接尚未接入");

  // Switch to Mind tab and inspect candidate queue.
  await app.press("id:inspector-tab-mind");
  await app.waitUntil(() => app.shows("id:mind-absorb-all"), { timeout: 10000 });
  expect(app.shows("id:mind-candidates")).toBe(true);
  await app.press("id:mind-footer-close");
  await app.waitUntil(() => !app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  expectCleanCopy(app.texts());
});

test("model drawer, ReadinessHull settings, engine switcher, repo and worker overlays all open and close cleanly", async () => {
  const app = await openWide();
  expect(app.shows("id:engine-alert")).toBe(true);

  await app.press("id:model-capsule");
  await app.waitUntil(() => app.shows("id:model-drawer"), { timeout: 10000 });
  await app.waitUntil(() => app.shows("id:model-option-openai-gpt-5.2-mini"), { timeout: 10000 });
  await app.press("id:model-option-openai-gpt-5.2-mini");
  await app.press("id:model-drawer-done");
  await app.waitUntil(() => !app.shows("id:model-drawer"), { timeout: 10000 });
  expect(app.texts()).toContain("Claude Code · gpt-5.2-mini");

  await app.press("id:console-settings");
  await app.waitUntil(() => app.shows("id:appearance-settings"), { timeout: 10000 });
  await app.press("id:settings-change-engine");
  await app.waitUntil(() => app.shows("id:engine-switcher-row-dsh"), { timeout: 10000 });
  await app.press("id:engine-switcher-row-dsh");
  await app.waitUntil(() => app.enabled("id:engine-switcher-apply"), { timeout: 10000 });
  await app.press("id:engine-switcher-apply");
  await app.waitUntil(() => !app.shows("id:engine-switcher"), { timeout: 10000 });
  expect(app.texts()).toContain("DeepSeek Harness · 默认模型");
  await app.press("id:settings-back");
  await app.waitUntil(() => app.shows("id:v3-topbar"), { timeout: 10000 });

  await app.press("id:repo-mount-open");
  await app.waitUntil(() => app.shows("id:repo-mount-panel"), { timeout: 10000 });
  await app.paste("id:repo-path-input", { text: "/tmp/console-repo" });
  await app.press("id:repo-attach");
  await app.waitUntil(() => app.shows("id:repo-row-repo_console"), { timeout: 10000 });
  await app.press("id:repo-panel-close");
  await app.waitUntil(() => !app.shows("id:repo-mount-panel"), { timeout: 10000 });

  await createFactoryViaUi(app, "Worker 工厂");
  await app.press("id:worker-panel-open");
  await app.waitUntil(() => app.shows("id:worker-row-wk-1"), { timeout: 10000 });
  await app.press("id:worker-panel-close");
  await app.waitUntil(() => !app.shows("id:worker-panel"), { timeout: 10000 });
  expectCleanCopy(app.texts());
});

test("a global alarm with no factory renders a row and its confirm button clears it", async () => {
  const app = await openWide();
  await createFactoryViaUi(app, "全局告警工厂");

  await app.paste("id:hub-composer-input", { text: "触发全局告警" });
  await app.press("id:hub-composer-send");
  await app.waitUntil(() => app.shows("id:global-alarm"), { timeout: 10000 });
  expect(app.texts()).toContain("重启恢复未完成，需要确认状态");
  expect(app.shows("id:global-alarm-ack")).toBe(true);

  await app.press("id:global-alarm-ack");
  await app.waitUntil(() => !app.shows("id:global-alarm"), { timeout: 10000 });
  // W2: global alarms must never duplicate as L2 cards in HubAssistantPanel.
  expect(app.shows("id:l2-card-alarm-1")).toBe(false);
  expectCleanCopy(app.texts());
});
