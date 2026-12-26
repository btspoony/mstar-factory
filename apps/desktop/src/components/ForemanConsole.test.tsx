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

const LAYER1_BANNED = [
  "画布总览",
  "工作安排模板",
  "清单兜底",
  "驱动与设置",
  "local",
  "local-mini",
  "gcp-vps",
  "Mindcore",
  "rev ",
  "capture",
  "promote",
  "drop",
  "absorb",
  "adopt",
  "running",
  "attention",
  "blocked",
  "done",
  "TAKING_OVER",
  "Foreman",
  "pm",
  "mgr",
  "drt",
  "0 Token",
  "0.6E",
  "OpenUI",
  "Live-Ref",
  "bundleId",
  "prRef",
  "worktree",
  "hc addr",
  "Herdr",
  "PetCue:",
  "在浏览器打开 MStar View",
  "在 Herdr 中接管",
] as const;

function expectCleanCopy(texts: readonly string[]) {
  const joined = texts.join("\n");
  for (const word of FORBIDDEN_COPY) expect(joined).not.toContain(word);
}

function expectLayer1NoJargon(texts: readonly string[]) {
  const joined = texts.join("\n");
  for (const banned of LAYER1_BANNED) {
    expect(joined).not.toContain(banned);
  }
}

async function openWide() {
  const app = await open(ENTRY, WIDE);
  await app.waitUntil(() => app.shows("id:v3-topbar") && app.shows("id:scene-dashboard"), {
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

async function showInAssistantStream(app: App, id: string) {
  for (let i = 0; i < 8; i++) {
    if (app.shows(`id:${id}`)) return;
    await app.scroll("id:hub-assistant-stream", 300);
  }
  for (let i = 0; i < 8 && !app.shows(`id:${id}`); i++) {
    await app.scroll("id:hub-assistant-stream", -300);
  }
  expect(app.shows(`id:${id}`)).toBe(true);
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

test("Layout 3a wide renders SceneRenderer dashboard and collapsible Hub Assistant with Layer 1 copy", async () => {
  const app = await openWide();
  const root = app.layout("id:foreman-console");
  expect(root?.width).toBe(1360);
  expect(root?.height).toBe(860);
  expect(app.shows("id:measure-560-seen")).toBe(false);
  expect(app.shows("id:narrow-banner")).toBe(false);
  expect(app.shows("id:scene-dashboard")).toBe(true);
  expect(app.shows("id:hub-assistant-panel")).toBe(true);
  expect(app.shows("id:scene-empty")).toBe(true);
  expect(app.shows("id:scene-pet-bubble")).toBe(true);
  expect(app.shows("id:toggle-hub-btn")).toBe(true);
  expect(app.shows("id:detail-mode-toggle")).toBe(true);
  expect(app.texts()).toContain("Mstar Factory · 注意力总控台");
  expect(app.texts()).toContain("小星");
  for (const label of ["全局看板", "团队分工", "列表视图", "偏好设置"]) {
    expect(app.texts()).toContain(label);
  }
  expectLayer1NoJargon(app.texts());
  expectCleanCopy(app.texts());

  const canvasBox = app.layout("id:scene-dashboard");
  const hubBox = app.layout("id:hub-assistant-panel");
  expect(canvasBox).not.toBeNull();
  expect(hubBox).not.toBeNull();
  expect(hubBox!.x).toBeGreaterThanOrEqual(canvasBox!.x + canvasBox!.width - 2);

  await app.press("id:toggle-hub-btn");
  await app.waitUntil(() => !app.shows("id:hub-assistant-panel"), { timeout: 10000 });
  expect(app.texts()).toContain("展开 小星");
  await app.press("id:toggle-hub-btn");
  await app.waitUntil(() => app.shows("id:hub-assistant-panel"), { timeout: 10000 });
  expect(app.texts()).toContain("收起 小星");

  await app.press("id:assistant-context-pill");
  await app.waitUntil(() => app.shows("id:context-handoff-modal"), { timeout: 10000 });
  await app.press("id:context-modal-close");
  await app.waitUntil(() => !app.shows("id:context-handoff-modal"), { timeout: 10000 });
  expectCleanCopy(app.texts());
});

test("detail-mode-toggle expands Layer 2 expert fields smoothly and collapses back", async () => {
  const app = await openWide();
  expect(app.accessibility("id:detail-mode-toggle")).toMatchObject({
    selected: false,
    expanded: false,
  });
  expectLayer1NoJargon(app.texts());

  await createFactoryViaUi(app, "详情工厂");
  await app.waitUntil(() => app.shows("id:scene-actor-select-factory-1:wk-1"), { timeout: 10000 });
  expect(app.shows("id:scene-empty")).toBe(false);
  expect(app.texts()).toContain("本机电脑");
  expect(app.texts()).not.toContain("hc 地址");
  expectLayer1NoJargon(app.texts());

  await app.press("id:detail-mode-toggle");
  await app.waitUntil(() => app.texts().includes("画布总览"), { timeout: 10000 });
  expect(app.accessibility("id:detail-mode-toggle")).toMatchObject({
    selected: true,
    expanded: true,
  });
  const expertBody = app.texts().join("\n");
  for (const expert of [
    "工作安排模板",
    "清单兜底",
    "驱动与设置",
    "hc 地址",
    "分支",
    "Mindcore 0.2.0",
    "rev ",
    "capture",
    "0 Token",
    "0.6E",
    "OpenUI",
    "PetCue:",
  ]) {
    expect(expertBody).toContain(expert);
  }

  await app.press("id:nav-tab-templates");
  await app.waitUntil(() => app.shows("id:work-templates-view"), { timeout: 10000 });
  expect(app.texts()).toContain("Foreman (orche)");
  expect(app.shows("id:advanced-roles-list")).toBe(true);

  await app.press("id:nav-tab-canvas");
  await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 10000 });
  await app.press("id:detail-mode-toggle");
  await app.waitUntil(() => app.texts().includes("全局看板"), { timeout: 10000 });
  expect(app.accessibility("id:detail-mode-toggle")).toMatchObject({
    selected: false,
    expanded: false,
  });
  expect(app.texts().join("\n")).not.toContain("0 Token");
  expectLayer1NoJargon(app.texts());
});

test("narrow 720 x 560 shows banner and cleanly switches single-pane Canvas and Hub Assistant", async () => {
  const app = await openNarrow();
  const root = app.layout("id:foreman-console");
  expect(root?.width).toBe(720);
  expect(root?.height).toBe(560);
  expect(app.texts()).toContain(
    "窄屏模式：已折叠为单主区，可切换全局看板 / 团队分工 / 列表视图 / 偏好设置 / 小星。",
  );
  expect(app.shows("id:scene-dashboard")).toBe(true);
  expect(app.shows("id:hub-assistant-panel")).toBe(false);

  await app.press("id:toggle-hub-btn");
  await app.waitUntil(() => app.shows("id:hub-assistant-panel"), { timeout: 10000 });
  expect(app.shows("id:scene-dashboard")).toBe(false);

  await app.press("id:nav-tab-templates");
  await app.waitUntil(() => app.shows("id:work-templates-view"), { timeout: 10000 });
  expect(app.shows("id:hub-assistant-panel")).toBe(false);
  expectCleanCopy(app.texts());
});

test("all 4 tabs work seamlessly in boss copy and Work Templates keeps expert roles collapsed by default", async () => {
  const app = await openWide();
  expect(app.shows("id:scene-dashboard")).toBe(true);
  expect(app.texts()).toContain("团队分工");

  await app.press("id:nav-tab-templates");
  await app.waitUntil(() => app.shows("id:work-templates-view"), { timeout: 10000 });
  expect(app.shows("id:role-card-foreman")).toBe(true);
  expect(app.shows("id:role-card-pm")).toBe(true);
  expect(app.shows("id:role-card-mgr")).toBe(true);
  expect(app.shows("id:role-card-drt")).toBe(true);
  for (const role of ["总管", "开发", "核验", "专项"]) {
    expect(app.texts()).toContain(role);
  }
  expect(app.shows("id:advanced-roles-list")).toBe(false);
  await app.press("id:toggle-advanced-roles");
  await app.waitUntil(() => app.shows("id:advanced-roles-list"), { timeout: 10000 });
  expectLayer1NoJargon(app.texts());

  await app.press("id:nav-tab-list");
  await app.waitUntil(() => app.shows("id:scene-plain-list"), { timeout: 10000 });
  expect(app.shows("id:scene-plain-table")).toBe(true);
  expect(app.texts()).toContain("列表视图");
  expectLayer1NoJargon(app.texts());

  await app.press("id:nav-tab-settings");
  await app.waitUntil(() => app.shows("id:hub-settings-view"), { timeout: 10000 });
  expect(app.shows("id:settings-persona-card")).toBe(true);
  expect(app.texts()).toContain("偏好设置");
  expect(app.texts()).toContain("项目偏好与经验");
  expectLayer1NoJargon(app.texts());

  await app.press("id:nav-tab-canvas");
  await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 10000 });
});

test("create factory flow updates SceneRenderer actors and memory card, and memory opens drawer", async () => {
  const app = await openWide();
  await app.press("id:new-factory");
  await app.waitUntil(() => app.shows("id:new-factory-input"), { timeout: 10000 });
  await app.paste("id:new-factory-input", { text: "不会保留" });
  await app.press("id:new-factory-cancel");
  await app.waitUntil(() => !app.shows("id:new-factory-input"), { timeout: 10000 });
  expect(app.shows("id:scene-empty")).toBe(true);

  await app.press("id:new-factory");
  await app.waitUntil(() => app.shows("id:new-factory-input"), { timeout: 10000 });
  await app.paste("id:new-factory-input", { text: "保存失败" });
  await app.press("id:new-factory-create");
  await app.waitUntil(() => app.shows("id:factory-error"), { timeout: 10000 });
  expect(app.texts()).toContain("暂时无法保存工厂，请稍后重试。");

  await app.clear("id:new-factory-input");
  await app.paste("id:new-factory-input", { text: "首个工厂" });
  await app.press("id:new-factory-create");
  await app.waitUntil(() => app.shows("id:scene-memory-select-factory-1"), { timeout: 10000 });
  expect(app.shows("id:scene-empty")).toBe(false);
  expect(app.texts()).toContain("首个工厂");
  expect(app.texts()).toContain("项目偏好与经验");

  await app.press("id:scene-memory-select-factory-1");
  await app.waitUntil(() => app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  expect(app.shows("id:mind-candidates")).toBe(true);
  expect(app.texts()).toContain("项目偏好与经验");
  await app.press("id:mind-footer-close");
  await app.waitUntil(() => !app.shows("id:node-inspector-drawer"), { timeout: 10000 });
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

test("alarm creates L2 card with ZERO preselection; confirm clears badge, keeps timeline record and returns composer focus", async () => {
  const app = await openWide();
  await createFactoryViaUi(app, "告警工厂");

  await app.paste("id:hub-composer-input", { text: "请处理这条告警" });
  await app.press("id:hub-composer-send");
  await app.clear("id:hub-composer-input");
  await showInAssistantStream(app, "l2-card-alarm-1");
  expect(app.texts().join("\n")).toContain("告警工厂：模型请求超时，需要确认已恢复");
  expect(app.texts().some((text) => text.includes("1 项待拍板"))).toBe(true);

  await showInAssistantStream(app, "l2-option-alarm-1-acknowledge");
  expect(app.enabled("id:l2-confirm-alarm-1")).toBe(false);
  await app.press("id:l2-option-alarm-1-acknowledge");
  await app.waitUntil(() => app.enabled("id:l2-confirm-alarm-1"), { timeout: 10000 });
  await showInAssistantStream(app, "l2-confirm-alarm-1");
  await app.press("id:l2-confirm-alarm-1");
  await app.waitUntil(() => app.shows("id:l2-record-alarm-1"), { timeout: 10000 });

  // I-000370: keyboard input right after confirming lands in the composer without clicking it.
  await app.keyboard.press("v");
  await app.waitUntil(() => app.value("id:hub-composer-input") === "v", { timeout: 10000 });

  await showInAssistantStream(app, "l2-record-alarm-1");
  const recordText = app.texts().join("\n");
  expect(recordText).toContain("✓ 已记录拍板");
  expect(recordText).toContain("本次选择已记录在当前会话");
  expect(recordText).not.toContain("已记录至 owner-decisions.md");
  expect(recordText).not.toContain("MStar View");
  expect(app.shows("id:scene-pet-bubble")).toBe(true);
  expectCleanCopy(app.texts());
});

test("single timeline strips mstar-intent blocks, hides pure-intent bubbles and has no mechanical tag", async () => {
  const app = await openWide();
  await createFactoryViaUi(app, "协议剥离工厂");

  await app.paste("id:hub-composer-input", { text: "协议块测试" });
  await app.press("id:hub-composer-send");
  await app.waitUntil(() => app.texts().some((t) => t.includes("已核对当前进展，等你确认方向")), {
    timeout: 10000,
  });

  const joined = app.texts().join("\n");
  expect(joined).not.toContain("mstar-intent");
  expect(joined).not.toContain("CONSOLE_SECRET_INTENT");
  expect(joined).not.toContain("safe-note-tag");
  expect(joined).not.toContain("已整理成大白话");
  expect(app.shows("id:hub-snapshot-global-summary")).toBe(true);
  expect(app.texts()).toContain("此刻全局速览");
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
  expect(app.texts()).toContain("已提交给小星");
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

test("node brief drawer docks right of SceneRenderer dashboard, Escape closes modal before drawer, and Mind tab uses boss copy", async () => {
  const app = await openWide();
  await createFactoryViaUi(app, "抽屉工厂");
  await app.waitUntil(() => app.shows("id:scene-actor-select-factory-1:wk-1"), { timeout: 10000 });

  await app.press("id:scene-actor-select-factory-1:wk-1");
  await app.waitUntil(() => app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  expect(app.texts()).toContain("节点简报");
  expect(app.texts()).toContain("console-worker");
  expect(app.texts()).toContain("打开在线预览");
  expect(app.texts()).toContain("我来亲自接手");
  expect(app.texts()).toContain("查看项目记住的偏好");
  expect(app.texts()).not.toContain("在 Herdr 中接管");

  const canvasBox = app.layout("id:scene-stage-pane");
  const drawerBox = app.layout("id:node-inspector-drawer");
  expect(canvasBox).not.toBeNull();
  expect(drawerBox).not.toBeNull();
  expect(drawerBox!.x).toBeGreaterThanOrEqual(canvasBox!.x + canvasBox!.width - 2);
  expect(Math.abs(drawerBox!.y - canvasBox!.y)).toBeLessThanOrEqual(2);
  expect(drawerBox!.width).toBeGreaterThanOrEqual(350);

  await app.press("id:assistant-context-pill");
  await app.waitUntil(() => app.shows("id:context-handoff-modal"), { timeout: 10000 });
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:context-handoff-modal"), { timeout: 10000 });
  expect(app.shows("id:node-inspector-drawer")).toBe(true);

  await app.press("id:brief-takeover-herdr");
  await app.waitUntil(() => app.shows("id:inspector-action-notice"), { timeout: 10000 });
  expect(app.texts().join("\n")).toContain("接管桥接尚未接入");

  await app.press("id:inspector-tab-mind");
  await app.waitUntil(() => app.shows("id:mind-absorb-all"), { timeout: 10000 });
  expect(app.shows("id:mind-candidates")).toBe(true);
  expect(app.texts()).toContain("新经验等你点头（0 条待确认）");
  expect(app.texts()).toContain("全部记住（0）");
  expect(app.enabled("id:mind-absorb-all")).toBe(false);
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
  expect(app.shows("id:l2-card-alarm-1")).toBe(false);
  expectCleanCopy(app.texts());
});
