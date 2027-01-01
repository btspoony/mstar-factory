import { expect, open, test, type App } from "nsh/test";
import { findForbiddenUiCopy } from "../console-state-v3";
import {
  buildConsoleAdoptExternalRequest,
  buildConsoleIdentityUpsertRequest,
  createSceneSnapshotRefreshGuard,
  executeL2Confirmation,
  mergeL2DeliveryFeedback,
  projectOrchestratorCounts,
  readExternalTerminalTail,
  runL2ConfirmationAttempt,
  sanitizeTerminalTailText,
  selectL2OptionState,
  selectPrDirectUrl,
} from "./ForemanConsole";
import type { L2DecisionCardItem, L2DeliveryFeedback } from "../console-state-v3";
import type { FactorySceneIR, SceneActorIR } from "./scene-ir-contract";
import type { SingleProcessHub } from "../single-process-hub";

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
  "引擎",
  "模型",
] as const;

function expectCleanCopy(texts: readonly string[], allow: readonly string[] = []) {
  const joined = texts.join("\n");
  for (const word of FORBIDDEN_COPY) expect(joined).not.toContain(word);
  expect(findForbiddenUiCopy(joined).filter((hit) => !allow.includes(hit))).toEqual([]);
  expect(/(?<!…)…(?!…)/.test(joined)).toBe(false);
  expect(joined.includes("无预选默认项")).toBe(false);
  expect(joined.includes("没有发送回复")).toBe(false);
}

function expectLayer1NoJargon(texts: readonly string[], allow: readonly string[] = []) {
  const joined = texts.join("\n");
  for (const banned of LAYER1_BANNED) {
    if (allow.includes(banned)) continue;
    expect(joined).not.toContain(banned);
  }
}

// texts() lists a view's subtree as one contiguous run in tree order; drop that run so the rest of the screen stays strictly guarded.
function outsideViewTexts(app: App, selector: string): string[] {
  const all = app.texts();
  const scoped = app.texts(selector).join("");
  if (scoped.length === 0) return all;
  for (let start = 0; start < all.length; start++) {
    let joined = "";
    for (let end = start; end < all.length && joined.length < scoped.length; end++) {
      joined += all[end];
      if (joined === scoped) return [...all.slice(0, start), ...all.slice(end + 1)];
    }
  }
  throw new Error(`view ${selector} is not a contiguous run of app texts`);
}

async function openWide() {
  const app = await open(ENTRY, WIDE);
  await app.waitUntil(() => app.shows("id:workbench-topbar") && app.shows("id:scene-dashboard"), {
    timeout: 15000,
  });
  return app;
}

async function openNarrow() {
  const app = await open(ENTRY, NARROW);
  await app.waitUntil(() => app.shows("id:workbench-topbar") && app.shows("id:workbench-rail") && app.shows("id:scene-dashboard"), { timeout: 15000 });
  return app;
}

async function openTechDetails(app: App) {
  if (!app.shows("id:brief-tech-body")) {
    await app.press("id:brief-tech-toggle");
    await app.waitUntil(() => app.shows("id:brief-tech-body"), { timeout: 10000 });
  }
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
  await app.waitUntil(() => !app.shows("id:new-factory-input") && !app.shows("id:scene-empty"), {
    timeout: 10000,
  });
}

const ACTOR = "id:scene-actor-select-factory-1:wk-1";
const DRAWER = "id:node-inspector-drawer";

async function createFactoryWithActor(app: App, name: string) {
  await createFactoryViaUi(app, name);
  await app.waitUntil(() => app.shows(ACTOR), { timeout: 10000 });
}

async function openActorDrawer(app: App) {
  await app.press(ACTOR);
  await app.waitUntil(() => app.shows(DRAWER), { timeout: 10000 });
}

async function openFactoryDrawer(app: App, name: string) {
  await createFactoryWithActor(app, name);
  await openActorDrawer(app);
}

async function enterActorSubCanvas(app: App, actorId: string) {
  const selector = `id:scene-actor-select-${actorId}`;
  await app.press(selector, { position: { x: 24, y: 14 } });
  await app.press(selector, { position: { x: 24, y: 14 } });
  await app.waitUntil(() => app.shows("id:scene-subcanvas-breadcrumb") && app.shows("id:scene-subcanvas-stage"), {
    timeout: 10000,
  });
  if (app.shows("id:node-inspector-drawer")) {
    await app.press("id:inspector-close");
    await app.waitUntil(() => !app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  }
}

async function sendComposer(app: App, text: string) {
  await app.paste("id:hub-composer-input", { text });
  await app.waitUntil(() => app.enabled("id:hub-composer-send"), { timeout: 10000 });
  await app.press("id:hub-composer-send");
}

async function takeOverViaDrawer(app: App) {
  await app.press("id:brief-takeover-herdr");
  await app.waitUntil(() => app.shows("id:taking-over-banner"), { timeout: 10000 });
}

test("workbench shell renders slim topbar, 56px rail, canvas stage, collapsible dock and status bar", async () => {
  const app = await openWide();
  const root = app.layout("id:foreman-console");
  expect(root?.width).toBe(1360);
  expect(root?.height).toBe(860);
  expect(app.shows("id:measure-560-seen")).toBe(false);
  expect(app.shows("id:workbench-topbar")).toBe(true);
  expect(app.layout("id:workbench-topbar")?.height).toBe(42);
  expect(app.layout("id:workbench-rail")?.width).toBe(56);
  expect(app.layout("id:workbench-statusbar")?.height).toBe(27);
  expect(app.shows("id:assistant-dock")).toBe(true);
  expect(app.shows("id:scene-dashboard")).toBe(true);
  expect(app.shows("id:hub-assistant-panel")).toBe(true);
  expect(app.shows("id:scene-empty")).toBe(true);
  expect(app.shows("id:scene-pet-bubble")).toBe(false);
  expect(app.shows("id:scene-factory-strip")).toBe(false);
  expect(app.shows("id:scene-footer-bar")).toBe(false);
  expect(app.shows("id:toggle-hub-btn")).toBe(true);
  expect(app.shows("id:detail-mode-toggle")).toBe(true);
  expect(app.shows("id:new-factory")).toBe(true);
  expect(app.texts("id:new-factory").join("")).toContain("+ 新建项目");
  expect(app.texts().filter((text) => text === "+ 新建项目")).toHaveLength(1);
  expect(app.shows("id:scene-create-factory")).toBe(false);
  expect(app.shows("id:nav-tab-canvas")).toBe(false);
  expect(app.texts()).toContain("全局画布");
  expect(app.texts()).toContain("小星");
  expect(app.texts()).toContain("你好，我是小星");
  expect(app.texts().join("\n")).not.toContain("+ 新建产线");
  expect(app.texts().join("\n")).not.toContain("+ 新建工厂");
  expect(app.texts("id:console-header-title")).toEqual(["全局画布"]);
  expect(app.texts("id:workbench-statusbar").join("\n")).toContain("值守中");
  // Zero-project cold start: calm launchpad instead of empty HUDs, zero counts, and duplicate CTAs.
  const launchpad = app.texts("id:scene-empty").join("\n");
  expect(launchpad).toContain("从第一个项目开始");
  expect(launchpad).toContain("把目标和团队放在一起，随时看见进展。");
  for (const id of ["scene-minimap", "scene-minimap-hud", "scene-top-bar-hud", "scene-bottom-right-hud", "scene-loc-filters", "scene-zoom-readout"]) {
    expect(app.count(`id:${id}`)).toBe(0);
  }
  for (const zero of ["0 项需关注", "已过滤 0 条播报", "0 项待拍板"]) {
    expect(app.texts().join("\n")).not.toContain(zero);
  }
  expect(app.shows("id:statusbar-counts")).toBe(false);
  // Empty data keeps the assistant single-layer header and drops zero counts and the blue summary card.
  const hubPanel = app.layout("id:hub-assistant-panel")!;
  const hubStream = app.layout("id:hub-assistant-stream")!;
  expect(hubStream.y - hubPanel.y).toBeLessThanOrEqual(72);
  expect(app.shows("id:l2-pending-count")).toBe(false);
  expect(app.shows("id:zero-llm-gate-pill")).toBe(false);
  expect(app.shows("id:hub-snapshot-global-summary")).toBe(false);
  const hubText = app.texts("id:hub-assistant-panel").join("\n");
  for (const zero of ["0 件事等你拿主意", "0 条进展简报", "0 条线在推进", "0 件等你拿主意", "0 条新经验待点头"]) {
    expect(hubText).not.toContain(zero);
  }
  expect(hubText).toContain("你好，我是小星");
  expectLayer1NoJargon(app.texts());
  expectCleanCopy(app.texts());

  const canvasBox = app.layout("id:scene-dashboard");
  const hubBox = app.layout("id:hub-assistant-panel");
  expect(canvasBox).not.toBeNull();
  expect(hubBox).not.toBeNull();
  expect(hubBox!.x).toBeGreaterThanOrEqual(canvasBox!.x + canvasBox!.width - 2);

  await app.press("id:toggle-hub-btn");
  await app.waitUntil(() => !app.shows("id:hub-assistant-panel"), { timeout: 10000 });
  expect(app.shows("id:assistant-dock")).toBe(false);
  expect(app.accessibility("id:toggle-hub-btn")?.label).toBe("展开 小星");
  await app.press("id:toggle-hub-btn");
  await app.waitUntil(() => app.shows("id:hub-assistant-panel"), { timeout: 10000 });
  expect(app.shows("id:assistant-dock")).toBe(true);
  expect(app.accessibility("id:toggle-hub-btn")?.label).toBe("收起 小星");

  await app.press("id:assistant-context-pill");
  await app.waitUntil(() => app.shows("id:context-handoff-modal"), { timeout: 10000 });
  await app.press("id:context-modal-close");
  await app.waitUntil(() => !app.shows("id:context-handoff-modal"), { timeout: 10000 });
  expectCleanCopy(app.texts());
});

test("settingsOpen routes to in-shell settings instead of full-screen ReadinessHull", async () => {
  const app = await openWide();
  await app.press("id:engine-alert-settings");
  await app.waitUntil(() => app.shows("id:hub-settings-view"), { timeout: 10000 });
  expect(app.shows("id:workbench-rail")).toBe(true);
  expect(app.shows("id:workbench-topbar")).toBe(true);
  expect(app.shows("id:settings-view")).toBe(false);
  expect(app.shows("id:hub-scroll")).toBe(false);
  expect(app.shows("id:appearance-settings")).toBe(false);
  expect(app.texts("id:console-header-title")).toEqual(["偏好设置"]);
  expect(app.accessibility("id:rail-item-settings")).toMatchObject({ selected: true });
});

test("detail-mode-toggle expands Layer 2 expert fields smoothly and collapses back", async () => {
  const app = await openWide();
  expect(app.accessibility("id:detail-mode-toggle")).toMatchObject({
    selected: false,
    expanded: false,
  });
  expectLayer1NoJargon(app.texts());

  await createFactoryWithActor(app, "详情工厂");
  expect(app.shows("id:scene-empty")).toBe(false);
  expect(app.texts()).toContain("本机电脑");
  expect(app.texts()).toContain("看板主线");
  expect(app.texts()).not.toContain("hc 地址");
  expectLayer1NoJargon(app.texts());

  await app.press("id:detail-mode-toggle");
  await app.waitUntil(() => app.shows("id:scene-actor-expert-factory-1:wk-1"), { timeout: 10000 });
  expect(app.accessibility("id:detail-mode-toggle")).toMatchObject({
    selected: true,
    expanded: true,
  });
  expect(app.texts("id:console-header-title")).toEqual(["全局画布"]);
  const expertBody = app.texts().join("\n");
  for (const expert of ["Claude Code", "feat/console-test", "claude-sonnet-4"]) {
    expect(expertBody).toContain(expert);
  }

  await app.press("id:rail-item-team");
  await app.waitUntil(() => app.shows("id:work-templates-view"), { timeout: 10000 });
  expect(app.texts()).toContain("Foreman (orche)");
  expect(app.shows("id:advanced-roles-list")).toBe(true);
  expect(app.texts().join("\n")).toContain("驱动引擎");
  expect(app.texts().join("\n")).toContain("默认模型");

  await app.press("id:rail-item-canvas");
  await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 10000 });
  await app.press("id:detail-mode-toggle");
  await app.waitUntil(() => !app.shows("id:scene-actor-expert-factory-1:wk-1"), { timeout: 10000 });
  expect(app.accessibility("id:detail-mode-toggle")).toMatchObject({
    selected: false,
    expanded: false,
  });
  expect(app.texts().join("\n")).not.toContain("0 Token");
  expectLayer1NoJargon(app.texts());
});

test("narrow 720 x 560 keeps 56px rail without overflow and switches stage and Hub Assistant", async () => {
  const app = await openNarrow();
  const root = app.layout("id:foreman-console");
  expect(root?.width).toBe(720);
  expect(root?.height).toBe(560);
  expect(app.layout("id:workbench-rail")?.width).toBe(56);
  for (const id of ["workbench-topbar", "workbench-body", "workbench-statusbar"]) {
    const box = app.layout(`id:${id}`);
    expect(box).not.toBeNull();
    expect(box!.x + box!.width).toBeLessThanOrEqual(720);
  }
  expect(app.shows("id:scene-dashboard")).toBe(true);
  expect(app.shows("id:hub-assistant-panel")).toBe(false);
  expect(app.shows("id:worker-panel-open")).toBe(false);
  const narrowTitle = app.layout("id:console-header-title");
  expect(narrowTitle).not.toBeNull();
  expect(narrowTitle!.width).toBeGreaterThan(0);
  expect(narrowTitle!.height).toBeGreaterThan(10);
  expect(narrowTitle!.height).toBeLessThan(30);
  expect(app.texts("id:console-header-title")).toEqual(["全局画布"]);

  await app.press("id:toggle-hub-btn");
  await app.waitUntil(() => app.shows("id:hub-assistant-panel"), { timeout: 10000 });
  expect(app.shows("id:scene-dashboard")).toBe(false);
  expect(app.layout("id:workbench-rail")?.width).toBe(56);

  await app.press("id:rail-item-team");
  await app.waitUntil(() => app.shows("id:work-templates-view"), { timeout: 10000 });
  expect(app.shows("id:hub-assistant-panel")).toBe(false);
  expect(app.texts("id:console-header-title")).toEqual(["团队分工"]);
  expectCleanCopy(app.texts());
});

test("module rail routes team, list, memory, settings and canvas views with boss copy", async () => {
  const app = await openWide();
  expect(app.shows("id:scene-dashboard")).toBe(true);
  expect(app.texts("id:console-header-title")).toEqual(["全局画布"]);

  expectLayer1NoJargon(app.texts());

  await app.press("id:rail-item-team");
  await app.waitUntil(() => app.shows("id:work-templates-view"), { timeout: 10000 });
  expect(app.shows("id:role-card-foreman")).toBe(true);
  expect(app.shows("id:role-card-pm")).toBe(true);
  expect(app.shows("id:role-card-mgr")).toBe(true);
  expect(app.shows("id:role-card-drt")).toBe(true);
  for (const role of ["总管", "开发", "核验", "专项"]) {
    expect(app.texts()).toContain(role);
  }
  expect(app.texts()).toContain("默认按推荐方式安排，无需手动调整。");
  expect(app.shows("id:advanced-roles-list")).toBe(false);
  expectLayer1NoJargon(app.texts());
  await app.press("id:toggle-advanced-roles");
  await app.waitUntil(() => app.shows("id:advanced-roles-list"), { timeout: 10000 });
  expectLayer1NoJargon(app.texts());
  await app.press("id:toggle-advanced-roles");
  await app.waitUntil(() => !app.shows("id:advanced-roles-list"), { timeout: 10000 });

  await app.press("id:rail-item-list");
  await app.waitUntil(() => app.shows("id:list-fallback-view"), { timeout: 10000 });
  expect(app.shows("id:list-fallback-table")).toBe(true);
  expect(app.texts("id:console-header-title")).toEqual(["清单视图"]);
  expectLayer1NoJargon(app.texts());

  await app.press("id:rail-item-repos");
  await app.waitUntil(() => app.shows("id:repos-module-view") && app.shows("id:repo-mount-panel"), {
    timeout: 10000,
  });
  expect(app.texts("id:console-header-title")).toEqual(["项目与仓库"]);
  expect(app.shows("id:repo-path-input")).toBe(true);

  await app.press("id:rail-item-memory");
  await app.waitUntil(() => app.shows("id:memory-module-view"), { timeout: 10000 });
  expect(app.texts("id:console-header-title")).toEqual(["记忆与经验"]);
  expect(app.enabled("id:memory-keep-all")).toBe(false);
  expect(app.texts()).toContain("待确认候选");
  expect(app.texts()).toContain("已生效偏好");
  expectLayer1NoJargon(app.texts());

  await app.press("id:rail-item-settings");
  await app.waitUntil(() => app.shows("id:hub-settings-view"), { timeout: 10000 });
  expect(app.shows("id:workbench-rail")).toBe(true);
  expect(app.shows("id:workbench-topbar")).toBe(true);
  expect(app.shows("id:settings-view")).toBe(false);
  expect(app.shows("id:hub-scroll")).toBe(false);
  expect(app.shows("id:settings-unified-page")).toBe(true);
  expect(app.shows("id:settings-name-row")).toBe(true);
  expect(app.shows("id:settings-engine-name")).toBe(true);
  expect(app.shows("id:settings-model-summary")).toBe(true);
  expect(app.shows("id:settings-catalog-tier")).toBe(false);
  expect(app.shows("id:settings-advanced-body")).toBe(false);
  expect(app.texts()).toContain("偏好设置");
  expect(app.texts()).toContain("项目记忆");
  expectLayer1NoJargon(outsideViewTexts(app, "id:hub-settings-view"));
  expectLayer1NoJargon(app.texts("id:hub-settings-view"), ["引擎", "模型"]);

  await app.press("id:settings-advanced-toggle");
  await app.waitUntil(() => app.shows("id:settings-hc-label-sync"), { timeout: 10000 });
  expect(app.shows("id:settings-advanced-body")).toBe(true);

  await app.press("id:detail-mode-toggle");
  await app.waitUntil(() => app.shows("id:settings-catalog-tier"), { timeout: 10000 });
  expect(app.shows("id:settings-model-summary")).toBe(true);
  expect(app.texts().join("\n")).toContain("更换驱动引擎");
  expect(app.texts().join("\n")).toContain("模型与 Provider");

  await app.press("id:detail-mode-toggle");
  await app.waitUntil(() => !app.shows("id:settings-catalog-tier"), { timeout: 10000 });
  expectLayer1NoJargon(outsideViewTexts(app, "id:hub-settings-view"));
  expectLayer1NoJargon(app.texts("id:hub-settings-view"), ["引擎", "模型"]);

  await app.press("id:rail-item-canvas");
  await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 10000 });
  expectLayer1NoJargon(app.texts());
});

test("create factory flow updates SceneRenderer actors and memory card, and memory opens drawer", async () => {
  const app = await openWide();
  await app.press("id:new-factory");
  await app.waitUntil(() => app.shows("id:new-factory-input"), { timeout: 10000 });
  // Esc dismisses the inline create bar without creating a project.
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:new-factory-input"), { timeout: 10000 });
  expect(app.shows("id:scene-empty")).toBe(true);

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
  await app.waitUntil(() => app.shows("id:scene-actor-select-factory-1:wk-1"), { timeout: 10000 });
  expect(app.shows("id:scene-empty")).toBe(false);

  await enterActorSubCanvas(app, "factory-1:wk-1");
  await app.waitUntil(() => app.shows("id:scene-memory-select-factory-1"), { timeout: 10000 });
  expect(app.texts()).toContain("项目偏好与经验");

  await app.press("id:scene-memory-select-factory-1");
  await app.waitUntil(() => app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  expect(app.shows("id:memory-panel-drawer")).toBe(true);
  expect(app.shows("id:mind-candidates")).toBe(false);
  expect(app.shows("id:memory-scope-all")).toBe(false);
  expect(app.shows("id:memory-scope-factory-1")).toBe(true);
  expect(app.texts("id:memory-scope-factory-1")).toContain("首个工厂");
  expect(app.shows("id:memory-pending-section")).toBe(true);
  expect(app.texts("id:console-header-title")).toEqual(["全局画布"]);
  expect(app.texts()).toContain("项目偏好与经验");
  await app.press("id:inspector-close");
  await app.waitUntil(() => !app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  expect(app.texts("id:console-header-title")).toEqual(["全局画布"]);
  expectCleanCopy(app.texts());
});

test("inline rename in Hub Assistant syncs toggle button, rail Pet popover, and settings tab", async () => {
  const app = await openWide();
  await app.press("id:assistant-rename-trigger");
  await app.waitUntil(() => app.shows("id:assistant-rename-input"), { timeout: 10000 });
  await app.clear("id:assistant-rename-input");
  await app.paste("id:assistant-rename-input", { text: "阿明" });
  await app.press("id:assistant-rename-save");
  await app.waitUntil(() => app.accessibility("id:toggle-hub-btn")?.label === "收起 阿明" && app.texts().includes("阿明"), { timeout: 10000 });
  await app.press("id:rail-item-pet");
  await app.waitUntil(() => app.shows("id:pet-popover") && app.texts("id:pet-popover").join("\n").includes("阿明"), { timeout: 10000 });
  await app.press("id:pet-popover-close");
  await app.waitUntil(() => !app.shows("id:pet-popover"), { timeout: 10000 });

  await app.press("id:rail-item-settings");
  await app.waitUntil(() => app.shows("id:hub-settings-view"), { timeout: 10000 });
  expect(app.texts().join("\n")).toContain("阿明");
  expectCleanCopy(outsideViewTexts(app, "id:hub-settings-view"));
  expectCleanCopy(app.texts("id:hub-settings-view"), ["DesignMe"]);
});

test("alarm creates L2 card with ZERO preselection; confirm clears badge, keeps timeline record and returns composer focus", async () => {
  const app = await openWide();
  await createFactoryViaUi(app, "告警工厂");

  await sendComposer(app, "请处理这条告警");
  await app.clear("id:hub-composer-input");
  await showInAssistantStream(app, "l2-card-alarm-1");
  expect(app.texts().join("\n")).toContain("告警工厂：有一件事等你拿主意");
  expect(app.texts().join("\n")).not.toContain("告警工厂：模型请求超时，需要确认已恢复");
  expect(app.texts("id:rail-badge-canvas").join("")).toBe("1");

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
  expect(app.shows("id:scene-pet-bubble")).toBe(false);
  expect(app.shows("id:rail-item-pet")).toBe(true);
  expectCleanCopy(app.texts());
});

test("single timeline strips mstar-intent blocks, hides pure-intent bubbles and has no mechanical tag", async () => {
  const app = await openWide();
  await createFactoryViaUi(app, "协议剥离工厂");

  await sendComposer(app, "协议块测试");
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

  await sendComposer(app, "模拟拒绝保留这段草稿");

  await app.waitUntil(() => app.texts().includes("工厂正在处理上一条消息，请稍后再试"), { timeout: 10000 });
  expect(app.enabled("id:hub-composer-send")).toBe(true);
  expect(app.value("id:hub-composer-input")).toBe("模拟拒绝保留这段草稿");
});

test("clicking composer-cancel during an in-flight turn calls cancelTurn and re-enables the composer", async () => {
  const app = await openWide();
  await createFactoryViaUi(app, "取消测试工厂");

  await sendComposer(app, "保持运行测试取消");

  await app.waitUntil(() => app.shows("id:composer-cancel"), { timeout: 10000 });
  expect(app.texts()).toContain("已提交给小星");
  expect(app.texts()).toContain("停止生成");
  expect(app.enabled("id:hub-composer-send")).toBe(false);

  await app.press("id:composer-cancel");
  await app.waitUntil(() => !app.shows("id:composer-cancel"), { timeout: 10000 });
  await app.waitUntil(() => app.texts().join("\n").includes("已停止本轮生成，可继续留言。"), { timeout: 10000 });
  expect(app.texts().join("\n")).not.toContain("本轮回复未完成");

  await app.paste("id:hub-composer-input", { text: "取消后继续发送" });
  await app.waitUntil(() => app.enabled("id:hub-composer-send"), { timeout: 10000 });
  expectCleanCopy(app.texts());
});

test("rejected cancelTurn surfaces failure notice and keeps stop button available", async () => {
  const app = await openWide();
  await createFactoryViaUi(app, "取消失败工厂");

  await sendComposer(app, "模拟取消失败");

  await app.waitUntil(() => app.shows("id:composer-cancel"), { timeout: 10000 });
  await app.press("id:composer-cancel");
  await app.waitUntil(() => app.texts().includes("停止生成失败，请稍后重试"), { timeout: 10000 });
  expect(app.shows("id:composer-cancel")).toBe(true);
  expect(app.enabled("id:hub-composer-send")).toBe(false);
  expectCleanCopy(app.texts());
});

test("node brief drawer docks non-occluding at 372px without covering the canvas HUD, Escape closes modal before drawer, and Mind tab uses boss copy", async () => {
  const app = await openWide();
  await createFactoryWithActor(app, "抽屉工厂");
  const stageBefore = app.layout("id:scene-stage-pane");
  expect(stageBefore).not.toBeNull();

  await openActorDrawer(app);
  expect(app.texts()).toContain("节点简报");
  expect(app.texts()).toContain("看板主线");
  expect(app.texts()).toContain("打开在线预览");
  expect(app.texts()).toContain("我来亲自接手");
  expect(app.texts()).toContain("查看项目记住的偏好");
  expect(app.texts()).not.toContain("在 Herdr 中接管");

  const canvasBox = app.layout("id:scene-stage-pane");
  const drawerBox = app.layout("id:node-inspector-drawer");
  expect(canvasBox).not.toBeNull();
  expect(drawerBox).not.toBeNull();
  expect(app.texts("id:console-header-title")).toEqual(["全局画布"]);
  // Docked side panel: 372px, the canvas yields space instead of being covered, and the HUD stays clear.
  expect(drawerBox!.width).toBeCloseTo(372, 0);
  expect(canvasBox!.width).toBeLessThan(stageBefore!.width - 300);
  expect(drawerBox!.x).toBeGreaterThanOrEqual(canvasBox!.x + canvasBox!.width - 2);
  expect(drawerBox!.x + drawerBox!.width).toBeLessThanOrEqual(stageBefore!.x + stageBefore!.width + 2);
  const hudBox = app.layout("id:scene-bottom-right-hud");
  expect(hudBox).not.toBeNull();
  expect(hudBox!.x + hudBox!.width).toBeLessThanOrEqual(drawerBox!.x + 1);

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
  // Bottom exit action is shared across tabs; the third duplicate close control is gone.
  expect(app.count("id:mind-footer-close")).toBe(0);
  expect(app.shows("id:inspector-footer-close")).toBe(true);
  await app.press("id:inspector-footer-close");
  await app.waitUntil(() => !app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  expectCleanCopy(app.texts());
});

test("double Esc closes the Level 1 brief drawer first and only then returns to Level 0", async () => {
  const app = await openWide();
  await createFactoryWithActor(app, "双Esc工厂");
  await enterActorSubCanvas(app, "factory-1:wk-1");
  await app.waitUntil(
    () => app.shows("id:scene-subcanvas-breadcrumb") && (app.accessibility("id:scene-dashboard")?.value ?? "").includes("level=1"),
    { timeout: 10000 },
  );

  await app.press("id:scene-actor-select-factory-1:wk-1");
  await app.waitUntil(() => app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  expect(app.accessibility("id:scene-dashboard")?.value).toContain("level=1");

  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  // First Esc only closes the brief; the sub-canvas stays open.
  expect(app.accessibility("id:scene-dashboard")?.value).toContain("level=1");
  expect(app.shows("id:scene-subcanvas-breadcrumb")).toBe(true);

  await app.keyboard.press("escape");
  await app.waitUntil(
    () => app.shows("id:scene-zones-grid") && app.count("id:scene-subcanvas-breadcrumb") === 0,
    { timeout: 10000 },
  );
  expect(app.accessibility("id:scene-dashboard")?.value).toContain("level=0");
});

test("pet rail entry links petVisible and the popover state and closes on Esc", async () => {
  const app = await openWide();
  expect(app.texts("id:probe-pet-visible").join("")).toBe("petVisible:true");

  await app.press("id:rail-item-pet");
  await app.waitUntil(() => app.shows("id:pet-popover"), { timeout: 10000 });
  expect(app.texts("id:pet-popover-window-state").join("")).toContain("显示中");
  await app.press("id:pet-popover-toggle");
  await app.waitUntil(() => app.texts("id:probe-pet-visible").join("") === "petVisible:false", { timeout: 10000 });
  expect(app.texts("id:pet-popover-window-state").join("")).toContain("已隐藏");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:pet-popover"), { timeout: 10000 });
  expect(app.accessibility("id:rail-item-pet")).toMatchObject({ selected: false });
});

test("model drawer, in-shell settings, engine switcher, repo and node drawer open and close cleanly without legacy Worker button", async () => {
  const app = await openWide();
  expect(app.shows("id:engine-alert")).toBe(true);

  await app.press("id:detail-mode-toggle");
  await app.press("id:rail-item-settings");
  await app.waitUntil(() => app.shows("id:settings-open-model"), { timeout: 10000 });
  expect(app.shows("id:workbench-rail")).toBe(true);
  expect(app.shows("id:workbench-topbar")).toBe(true);
  // The bottom-bar standalone full-screen settings entry is gone.
  expect(app.count("id:console-settings")).toBe(0);
  await app.press("id:settings-open-model");
  await app.waitUntil(() => app.shows("id:model-drawer"), { timeout: 10000 });
  await app.waitUntil(() => app.shows("id:model-option-openai-gpt-5.2-mini"), { timeout: 10000 });
  await app.press("id:model-option-openai-gpt-5.2-mini");
  await app.press("id:model-drawer-done");
  await app.waitUntil(() => !app.shows("id:model-drawer"), { timeout: 10000 });
  expect(app.texts("id:settings-model-summary")).toEqual(["Claude Code · gpt-5.2-mini"]);

  await app.press("id:settings-change-engine");
  await app.waitUntil(() => app.shows("id:engine-switcher-row-dsh"), { timeout: 10000 });
  await app.press("id:engine-switcher-row-dsh");
  await app.waitUntil(() => app.enabled("id:engine-switcher-apply"), { timeout: 10000 });
  await app.press("id:engine-switcher-apply");
  await app.waitUntil(() => !app.shows("id:engine-switcher"), { timeout: 10000 });
  await app.waitUntil(() => app.texts().includes("DeepSeek Harness · 默认模型"), { timeout: 10000 });
  // Still inside the workbench shell; no full-screen ReadinessHull takeover.
  expect(app.shows("id:workbench-topbar")).toBe(true);
  expect(app.shows("id:appearance-settings")).toBe(false);
  await app.press("id:rail-item-canvas");
  await app.waitUntil(() => app.shows("id:scene-dashboard") && app.shows("id:workbench-topbar"), { timeout: 10000 });
  if (app.accessibility("id:detail-mode-toggle")?.expanded) {
    await app.press("id:detail-mode-toggle");
    await app.waitUntil(() => !app.accessibility("id:detail-mode-toggle")?.expanded, { timeout: 10000 });
  }

  await app.press("id:rail-item-repos");
  await app.waitUntil(() => app.shows("id:repo-mount-panel"), { timeout: 10000 });
  await app.paste("id:repo-path-input", { text: "/tmp/console-repo" });
  await app.press("id:repo-attach");
  await app.waitUntil(() => app.shows("id:repo-row-repo_console"), { timeout: 10000 });
  await app.press("id:rail-item-canvas");
  await app.waitUntil(() => !app.shows("id:repo-mount-panel") && app.shows("id:scene-dashboard"), { timeout: 10000 });

  expect(app.shows("id:worker-panel-open")).toBe(false);
  await openFactoryDrawer(app, "节点抽屉替代工厂");
  await app.press("id:inspector-close");
  await app.waitUntil(() => !app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  expectCleanCopy(app.texts());
});

test("openUrl exit runs only on click after preview open and reports missing or failing port honestly", async () => {
  const app = await openWide();
  await openFactoryDrawer(app, "在线预览出口工厂");

  const logText = () => app.texts("id:exit-port-log").join("");
  const openUrlCount = () => (logText().match(/开链:/g) ?? []).length;
  expect(app.enabled("id:brief-open-mstar-view")).toBe(true);
  expect(openUrlCount()).toBe(0);

  await app.press("id:brief-open-mstar-view");
  await app.waitUntil(() => openUrlCount() === 1, { timeout: 10000 });
  const oneLog = logText();
  expect(oneLog.indexOf("预览桥:")).toBeLessThan(oneLog.indexOf("开链:"));
  expect(oneLog).toContain("开链:http://127.0.0.1:4321/view/");
  await app.waitUntil(() => app.texts().includes("已在浏览器打开在线预览"), { timeout: 10000 });

  await app.press("id:harness-openurl-fail");
  await app.press("id:brief-open-mstar-view");
  await app.waitUntil(() => openUrlCount() === 2, { timeout: 10000 });
  await app.waitUntil(() => app.texts().includes("打开外部链接失败，未获得系统权限"), { timeout: 10000 });

  await app.press("id:harness-no-openurl");
  await app.press("id:brief-open-mstar-view");
  await app.waitUntil(() => app.texts().some((item) => item.includes("外部链接打开出口尚未接入")), { timeout: 10000 });
  expect(openUrlCount()).toBe(2);

  await app.press("id:harness-no-openurl");
  await app.press("id:harness-openurl-ok");
  await app.press("id:harness-mstar-fail");
  await app.press("id:brief-open-mstar-view");
  await app.waitUntil(() => app.texts().includes("预览服务暂不可用"), { timeout: 10000 });
  expect(openUrlCount()).toBe(2);
  await app.press("id:harness-mstar-fail");
});

test("external_hc actor detail click opens node inspector drawer with synthesized brief", async () => {
  const app = await openWide();
  await app.press("id:harness-external-terminals");
  const externalId = "external:local:ext-term-1";
  await app.waitUntil(() => app.shows(`id:scene-actor-select-${externalId}`), { timeout: 10000 });
  await app.press(`id:scene-actor-select-${externalId}`);
  await app.waitUntil(() => app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  expect(app.texts()).toContain("外部联调终端");
  expect(app.texts().join("\n")).toContain("外部协作");

  await app.press("id:inspector-close");
  await app.waitUntil(() => !app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  expectCleanCopy(app.texts());
});

test("takeover rolls back local taking_over state when hub setTakingOver refuses or rejects", async () => {
  const scenarios = [
    { name: "接管拒绝工厂", toggle: "id:harness-takeover-refuse", search: "接管状态未获同步确认", notice: "接管状态未获同步确认，已恢复团队自动处理。" },
    { name: "接管异常工厂", toggle: "id:harness-takeover-reject", search: "接管同步发生异常", notice: "接管同步发生异常，已恢复团队自动处理，请稍后重试。" },
  ] as const;
  for (const item of scenarios) {
    const app = await openWide();
    await createFactoryWithActor(app, item.name);
    await app.press("id:harness-herdr-ok");
    await app.press(item.toggle);
    await openActorDrawer(app);

    await app.press("id:brief-takeover-herdr");
    await app.waitUntil(() => app.texts().some((text) => text.includes(item.search)), { timeout: 10000 });
    expect(app.shows("id:taking-over-banner")).toBe(false);
    expect(app.count("id:scene-actor-handback-factory-1:wk-1")).toBe(0);
    expect(app.count("id:scene-actor-takeover-factory-1:wk-1")).toBe(0);
    expect(app.texts("id:inspector-action-notice").join("\n")).toContain(item.notice);
    expect(app.texts("id:hub-composer-status").join("\n")).toContain(item.notice);
    expect(app.texts("id:brief-takeover-herdr")).toContain("我来亲自接手");

    await app.press(item.toggle);
    await app.press("id:harness-herdr-ok");
  }
});

test("external_hc takeover and handback clear every written key when factoryId is absent", async () => {
  const app = await openWide();
  await app.press("id:harness-herdr-ok");
  await app.press("id:harness-external-terminals");
  const externalId = "external:local:ext-term-1";
  await app.waitUntil(() => app.shows(`id:scene-actor-select-${externalId}`), { timeout: 10000 });
  expect(app.count(`id:scene-actor-takeover-${externalId}`)).toBe(0);

  // Whole p2 Canvas card click opens the inspector drawer; actions live in the drawer.
  await app.press(`id:scene-actor-select-${externalId}`);
  await app.waitUntil(() => app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  await takeOverViaDrawer(app);
  expect(app.texts()).toContain("你正在亲自处理，自动推进已暂停");
  await app.waitUntil(() => app.texts().includes("⏸ 已暂停自动推进，等你处理完再交还给团队"), { timeout: 10000 });

  await app.press("id:taking-over-hand-back");
  await app.waitUntil(() => !app.shows("id:taking-over-banner"), { timeout: 10000 });
  expect(app.texts()).toContain("已交还给团队继续处理。");
  expect(app.texts()).not.toContain("⏸ 已暂停自动推进，等你处理完再交还给团队");

  await takeOverViaDrawer(app);
  await app.press("id:brief-takeover-herdr");
  await app.waitUntil(() => !app.shows("id:taking-over-banner"), { timeout: 10000 });
  expect(app.texts()).toContain("已交还给团队继续处理。");
  expect(app.texts("id:brief-takeover-herdr")).toContain("我来亲自接手");
  await app.press("id:harness-herdr-ok");
});

test("external actor detail click prefers Scene IR actor over fuzzy managed address match", async () => {
  const app = await openWide();
  await app.press("id:harness-prefix-external");
  const externalId = "external:local:term-mid/wk-1";
  await app.waitUntil(() => app.shows(`id:scene-actor-select-${externalId}`), { timeout: 10000 });

  await app.press(`id:scene-actor-select-${externalId}`);
  await app.waitUntil(() => app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  await app.waitUntil(() => app.texts("id:node-inspector-drawer").join(" ").includes("外部前缀终端"), { timeout: 10000 });
  expect(app.texts("id:node-inspector-drawer").join(" ")).toContain("外部协作");
});

test("external brief drawer renders honest unknown elapsed and absent optional fields neutrally", async () => {
  const t0 = 1_800_000_000_000;
  const app = await open(ENTRY, { ...WIDE, clock: { time: t0 } });
  await app.waitUntil(() => app.shows("id:workbench-topbar") && app.shows("id:scene-dashboard"), { timeout: 15000 });
  await app.press("id:harness-external-terminals");
  const externalId = "external:local:ext-term-1";
  await app.waitUntil(() => app.shows(`id:scene-actor-select-${externalId}`), { timeout: 10000 });
  await app.press(`id:scene-actor-select-${externalId}`);
  await app.waitUntil(() => app.shows("id:node-inspector-drawer"), { timeout: 10000 });

  const drawerElapsed = () => {
    const texts = app.texts();
    const index = texts.indexOf("已耗时");
    return index >= 0 ? texts[index + 1] : undefined;
  };

  await app.waitUntil(() => drawerElapsed() === "—", { timeout: 10000 });
  expect(app.texts(`id:scene-actor-${externalId}`).join(" ")).not.toContain("已耗时");
  await app.press("id:detail-mode-toggle");
  expect(drawerElapsed()).toBe("—");
  expect(app.texts()).toContain("未提供");
  expect(app.texts()).toContain("未提供 · 未提供");
});

test("takeover and handback refresh the cached scene snapshot so the Canvas card reflects state", async () => {
  const app = await openWide();
  await app.press("id:harness-takeover-snapshot");
  await app.waitUntil(() => app.shows("id:scene-actor-select-factory-1:wk-1"), { timeout: 10000 });
  await app.press("id:harness-herdr-ok");
  await app.press("id:scene-actor-select-factory-1:wk-1");
  await app.waitUntil(() => app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  const snapshotCalls = () => {
    const match = /快照:(\d+)/.exec(app.texts("id:exit-port-log").join(""));
    return match === null ? 0 : Number(match[1]);
  };
  const beforeTakeover = snapshotCalls();

  await takeOverViaDrawer(app);
  await app.waitUntil(() => app.texts("id:scene-actor-factory-1:wk-1").join("\n").includes("已暂停自动推进"), { timeout: 10000 });
  await app.waitUntil(() => snapshotCalls() > beforeTakeover, { timeout: 10000 });
  const afterTakeover = snapshotCalls();

  await app.press("id:taking-over-hand-back");
  await app.waitUntil(() => !app.shows("id:taking-over-banner"), { timeout: 10000 });
  await app.waitUntil(() => !app.texts("id:scene-actor-factory-1:wk-1").join("\n").includes("已暂停自动推进"), { timeout: 10000 });
  await app.waitUntil(() => snapshotCalls() > afterTakeover, { timeout: 10000 });
  expect(app.texts("id:scene-actor-factory-1:wk-1").join("\n")).not.toContain("⏸");
  expect(app.shows("id:scene-actor-handback-factory-1:wk-1")).toBe(false);
  await app.press("id:harness-herdr-ok");
});

test("stale or failed scene snapshot refresh does not hide an active taking-over pause", async () => {
  const app = await openWide();
  await app.press("id:harness-takeover-snapshot");
  await app.waitUntil(() => app.shows("id:scene-actor-select-factory-1:wk-1"), { timeout: 10000 });
  await app.press("id:harness-herdr-ok");
  await app.press("id:scene-actor-select-factory-1:wk-1");
  await app.waitUntil(() => app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  await takeOverViaDrawer(app);

  await app.press("id:harness-takeover-snapshot-stale");
  await app.press("id:taking-over-hand-back");
  await app.waitUntil(() => app.texts("id:scene-actor-factory-1:wk-1").join("\n").includes("已暂停自动推进"), { timeout: 10000 });
  await app.waitUntil(() => app.texts("id:inspector-action-notice").join("\n").includes("交还请求已发送，等待场景刷新确认。"), { timeout: 10000 });
  expect(app.shows("id:taking-over-banner")).toBe(true);

  await app.press("id:harness-takeover-snapshot-stale");
  await app.press("id:harness-takeover-snapshot-fail");
  await app.press("id:taking-over-hand-back");
  await app.waitUntil(() => app.texts("id:scene-actor-factory-1:wk-1").join("\n").includes("已暂停自动推进"), { timeout: 10000 });
  expect(app.shows("id:taking-over-banner")).toBe(true);

  await app.press("id:harness-takeover-snapshot-fail");
  await app.press("id:harness-emit-collab");
  await app.waitUntil(() => app.texts("id:inspector-action-notice").join("\n").includes("已交还给团队继续处理。"), { timeout: 10000 });
  await app.waitUntil(() => !app.texts("id:scene-actor-factory-1:wk-1").join("\n").includes("已暂停自动推进"), { timeout: 10000 });
  await app.waitUntil(() => !app.shows("id:taking-over-banner"), { timeout: 10000 });
  expect(app.texts().join("\n")).not.toContain("交还请求已发送，等待场景刷新确认。");
  await app.press("id:harness-herdr-ok");
});

test("Herdr takeover shows TAKING_OVER state on drawer and SceneRenderer and handBack resets them", async () => {
  const app = await openWide();
  await createFactoryWithActor(app, "亲自接管工厂");
  await app.press("id:harness-herdr-ok");
  await openActorDrawer(app);

  await takeOverViaDrawer(app);
  expect(app.texts()).toContain("你正在亲自处理，自动推进已暂停");
  expect(app.texts().join("\n")).toContain("同步态:factory-1:wk-1:on");
  await app.waitUntil(() => app.texts().includes("⏸ 已暂停自动推进，等你处理完再交还给团队"), { timeout: 10000 });

  await app.press("id:taking-over-hand-back");
  await app.waitUntil(() => !app.shows("id:taking-over-banner"), { timeout: 10000 });
  await app.waitUntil(() => app.texts().join("\n").includes("同步态:factory-1:wk-1:off"), { timeout: 10000 });
  expect(app.texts()).not.toContain("⏸ 已暂停自动推进，等你处理完再交还给团队");
  expect(app.texts()).toContain("已交还给团队继续处理。");
  await app.press("id:harness-herdr-ok");
});

test("node drawer exposes real elapsed files snippet diff and consumes hc observation ports", async () => {
  const app = await openWide();
  await openFactoryDrawer(app, "真实节点字段工厂");

  await app.waitUntil(() => /终端数:([1-9]\d*)/.test(app.texts("id:exit-port-log").join("")), { timeout: 10000 });
  await app.press("id:brief-tech-toggle");
  await app.waitUntil(() => app.shows("id:brief-tech-body"), { timeout: 10000 });
  const joined = app.texts().join("\n");
  expect(joined).toContain("src/console-worker.ts");
  expect(joined).toContain("src/console-worker.test.ts");
  expect(joined).toContain("正在核对原子写入逻辑");
  expect(joined).toContain("src/console-worker.ts | 12 +++++++++---");
  const subtitle = app.texts().find((item) => item.includes("已耗时 ")) ?? "";
  expect(subtitle).toContain("已耗时");
  expect(subtitle).not.toContain("已耗时 —");
});

test("PetCue state lives in the rail Pet popover and follows hub bus events and scene subscription", async () => {
  const app = await openWide();
  await createFactoryViaUi(app, "桌宠信号工厂");
  expect(app.shows("id:scene-footer-bar")).toBe(false);
  await app.press("id:rail-item-pet");
  await app.waitUntil(() => app.shows("id:pet-popover"), { timeout: 10000 });
  expect(app.texts("id:pet-popover").join("\n")).toContain("悠闲待命");

  await sendComposer(app, "请处理这条告警");
  await app.waitUntil(() => app.texts("id:pet-popover").join("\n").includes("想听你的看法"), { timeout: 10000 });

  await app.press("id:harness-scene-hub");
  await app.waitUntil(() => app.texts("id:exit-port-log").join("").includes("订阅:1/0"), { timeout: 10000 });
  await app.waitUntil(() => app.shows("id:pet-popover"), { timeout: 10000 });

  await app.press("id:harness-emit-collab");
  await app.waitUntil(() => app.texts().includes("团队配合中"), { timeout: 10000 });
  await app.press("id:harness-emit-deliverable");
  await app.waitUntil(() => app.texts().includes("带回好消息"), { timeout: 10000 });

  await app.press("id:harness-hub-null");
  await app.waitUntil(() => app.shows("id:hub-connecting"), { timeout: 10000 });
  await app.waitUntil(() => app.texts("id:exit-port-log").join("").includes("订阅:1/1"), { timeout: 10000 });
});

test("hub-unready settings buttons show inline notice and engineAlert distinguishes reason", async () => {
  const app = await openWide();
  expect(app.texts()).toContain("当前工作方式未安装或找不到程序，请在偏好设置中重新扫描或重新选择。");
  expectLayer1NoJargon(app.texts());

  await app.press("id:harness-alert-missing");
  await app.waitUntil(() => app.texts().includes("当前工作方式未安装或找不到程序，请在偏好设置中重新扫描或重新选择。"), { timeout: 10000 });
  expectLayer1NoJargon(app.texts());
  await app.press("id:harness-alert-untrusted");
  await app.waitUntil(() => app.texts().includes("当前工作方式未通过信任校验，请在偏好设置中完成信任后重新扫描。"), { timeout: 10000 });
  expectLayer1NoJargon(app.texts());

  await app.press("id:harness-hub-null");
  await app.waitUntil(() => app.shows("id:hub-connecting"), { timeout: 10000 });
  expect(app.texts()).toContain("正在连接团队……");
  expectLayer1NoJargon(app.texts());
  expect(app.count("id:console-settings")).toBe(0);
  await app.press("id:engine-alert-settings");
  await app.waitUntil(() => app.shows("id:hub-unready-settings-notice"), { timeout: 10000 });
  expect(app.texts()).toContain("当前工作方式尚未就绪，暂时无法打开设置，请连接成功后再试。");
  expectLayer1NoJargon(app.texts());
  expect(app.shows("id:appearance-settings")).toBe(false);

  await app.press("id:engine-alert-settings");
  await app.waitUntil(() => app.shows("id:hub-unready-settings-notice"), { timeout: 10000 });
  expect(app.shows("id:appearance-settings")).toBe(false);

  // Hub recovery restores ready console and settings button opens settings normally.
  await app.press("id:harness-hub-restore");
  await app.waitUntil(() => app.shows("id:workbench-topbar"), { timeout: 15000 });
  await app.waitUntil(() => !app.shows("id:hub-unready-settings-notice"), { timeout: 10000 });

  await app.press("id:detail-mode-toggle");
  await app.waitUntil(() => app.texts().includes("引擎不可用 reason=untrusted"), { timeout: 10000 });
  await app.press("id:detail-mode-toggle");
  await app.waitUntil(() => app.texts().includes("当前工作方式未通过信任校验，请在偏好设置中完成信任后重新扫描。"), { timeout: 10000 });

  await app.press("id:engine-alert-settings");
  await app.waitUntil(() => app.shows("id:hub-settings-view"), { timeout: 10000 });
  expect(app.shows("id:workbench-topbar")).toBe(true);
  expect(app.shows("id:appearance-settings")).toBe(false);
  expect(app.shows("id:settings-view")).toBe(false);
});

test("node mind tab cross-project adopt previews read-only and adopts explicitly through mindcore ports", async () => {
  const app = await openWide();
  await createFactoryViaUi(app, "源项目甲");
  await createFactoryWithActor(app, "源项目乙");
  await app.press(ACTOR);
  await app.waitUntil(() => app.shows("id:inspector-tab-mind"), { timeout: 10000 });
  await app.press("id:inspector-tab-mind");
  await app.waitUntil(() => app.shows("id:mind-adopt-section"), { timeout: 10000 });
  expect(app.texts()).toContain("同步用到其他项目");

  await app.press("id:mind-adopt-source-factory-2");
  await app.waitUntil(() => app.shows("id:mind-adopt-preview-list"), { timeout: 10000 });
  expect(app.texts()).toContain("跨项目复用提交前自检约定");
  expect(app.texts()).toContain("共享发布检查清单");
  expect(app.texts().join("\n")).not.toContain("采纳条目:");
  expect(app.texts().join("\n")).toContain("预览源:factory-1->factory-2");

  await app.press("id:mind-adopt-item-rec-sync-1");
  await app.waitUntil(() => app.texts().join("\n").includes("采纳条目:factory-1:rec-sync-1"), { timeout: 10000 });
  await app.press("id:mind-adopt-item-ent-sync-2");
  await app.waitUntil(() => app.texts().join("\n").includes("采纳条目:factory-1:ent-sync-2"), { timeout: 10000 });
  expect(app.texts()).toContain("已同步一条经验到当前项目");
});

test("a global alarm with no factory renders a row and its confirm button clears it", async () => {
  const app = await openWide();
  await createFactoryViaUi(app, "全局告警工厂");

  await sendComposer(app, "触发全局英文技术告警");
  await app.waitUntil(() => app.shows("id:global-alarm"), { timeout: 10000 });
  expect(app.texts("id:global-alarm").join("\n")).toContain("后台值守发现一处异常，等你确认。");
  for (const banned of ["running", "worktree", "Foreman", "wake reclaim"]) {
    expect(app.texts("id:global-alarm").join("\n")).not.toContain(banned);
  }
  expect(app.shows("id:global-alarm-ack")).toBe(true);

  await app.press("id:detail-mode-toggle");
  await app.waitUntil(() => app.texts("id:global-alarm").join("\n").includes("wake reclaim unproven: worktree running Foreman"), { timeout: 10000 });

  await app.press("id:global-alarm-ack");
  await app.waitUntil(() => !app.shows("id:global-alarm"), { timeout: 10000 });
  expect(app.shows("id:l2-card-alarm-1")).toBe(false);
  expectCleanCopy(app.texts());
});

test("Layer 1 decision cards and scene decisions hide raw English alarm reason until detailMode", async () => {
  const app = await openWide();
  await createFactoryViaUi(app, "英文告警工厂");

  await sendComposer(app, "请处理这条英文技术告警");
  await app.clear("id:hub-composer-input");
  await showInAssistantStream(app, "l2-card-alarm-1");

  const cardLayer1 = app.texts("id:l2-card-alarm-1").join("\n");
  expect(cardLayer1).toContain("英文告警工厂：有一件事等你拿主意");
  const allLayer1 = app.texts().join("\n");
  for (const banned of ["running", "worktree", "Foreman", "wake reclaim"]) {
    expect(cardLayer1).not.toContain(banned);
  }
  expect(allLayer1).not.toContain("wake reclaim");

  await app.press("id:detail-mode-toggle");
  await app.scroll("id:hub-assistant-stream", 220);
  await app.waitUntil(() => app.texts("id:l2-card-alarm-1").join("\n").includes("wake reclaim unproven: worktree running Foreman"), { timeout: 10000 });
});

test("fallback scene IR projects worker preview_url label and shows it in Layer 2 expert lines", async () => {
  const app = await openWide();
  await createFactoryWithActor(app, "预览回退工厂");
  expect(app.count("id:scene-actor-preview-factory-1:wk-1")).toBe(0);

  await app.press("id:detail-mode-toggle");
  await app.waitUntil(() => app.texts("id:scene-actor-expert-factory-1:wk-1").join("\n").includes("http://127.0.0.1:4321/preview"), { timeout: 10000 });
});

test("scene snapshot decision counts on rail badge and status bar without fabricating fields in list module", async () => {
  const app = await openWide();
  await app.press("id:harness-scene-decision-hub");

  await app.waitUntil(() => app.shows("id:rail-badge-canvas"), { timeout: 10000 });
  expect(app.texts("id:rail-badge-canvas")).toEqual(["1"]);
  expect(app.shows("id:statusbar-counts")).toBe(false);
  expect(app.count("id:scene-decision-section")).toBe(0);
  expect(app.count("id:scene-decision-dec-snapshot-1")).toBe(0);

  await app.press("id:rail-item-list");
  await app.waitUntil(() => app.shows("id:list-fallback-view"), { timeout: 10000 });
  expect(app.texts("id:console-header-title")).toEqual(["清单视图"]);
  await app.press("id:detail-mode-toggle");
  expect(app.texts("id:statusbar-quiet").join("")).toContain("值守中 · 静默");
  const listBody = app.texts("id:list-module-view").join("\n");
  expect(listBody).not.toContain("bundle-abc");
  expect(listBody).not.toContain("#42");
});

test("zero-factory composer sends to resident chief and refreshes timeline when the turn completes", async () => {
  const app = await openWide();
  expect(app.shows("id:scene-empty")).toBe(true);

  await app.paste("id:hub-composer-input", { text: "自然完成" });
  await app.waitUntil(() => app.enabled("id:hub-composer-send"), { timeout: 10000 });
  await app.press("id:hub-composer-send");
  await app.waitUntil(() => app.texts("id:hub-composer-status").join("\n").includes("已提交给小星"), { timeout: 10000 });
  expect(app.value("id:hub-composer-input")).toBe("");
  await app.waitUntil(() => app.texts().some((text) => text.includes("已整理完成，可以继续留言。")), { timeout: 10000 });
  expect(app.shows("id:scene-empty")).toBe(true);
  expectCleanCopy(app.texts());
});

test("chief messages render chronologically and intent-only or failed turns use natural copy", async () => {
  const app = await openWide();

  await app.paste("id:hub-composer-input", { text: "快答第一问" });
  await app.waitUntil(() => app.enabled("id:hub-composer-send"), { timeout: 10000 });
  await app.press("id:hub-composer-send");
  await app.waitUntil(() => app.texts().some((text) => text.includes("收到：快答第一问")), { timeout: 10000 });

  await app.paste("id:hub-composer-input", { text: "快答第二问" });
  await app.waitUntil(() => app.enabled("id:hub-composer-send"), { timeout: 10000 });
  await app.press("id:hub-composer-send");
  await app.waitUntil(() => app.texts().some((text) => text.includes("收到：快答第二问")), { timeout: 10000 });

  const ordered = app.texts();
  const firstAsk = ordered.indexOf("快答第一问");
  const firstReply = ordered.findIndex((text) => text.includes("收到：快答第一问"));
  const secondAsk = ordered.indexOf("快答第二问");
  const secondReply = ordered.findIndex((text) => text.includes("收到：快答第二问"));
  expect(firstAsk).toBeGreaterThanOrEqual(0);
  expect(firstReply).toBeGreaterThan(firstAsk);
  expect(secondAsk).toBeGreaterThan(firstReply);
  expect(secondReply).toBeGreaterThan(secondAsk);

  await app.paste("id:hub-composer-input", { text: "仅意图回复" });
  await app.waitUntil(() => app.enabled("id:hub-composer-send"), { timeout: 10000 });
  await app.press("id:hub-composer-send");
  await app.waitUntil(() => app.texts().some((text) => text.includes("已收到，正在安排……")), { timeout: 10000 });
  const fallbackText = app.texts().join("\n");
  expect(fallbackText).not.toContain("mstar-intent");
  expect(fallbackText).not.toContain("CHIEF_SECRET_INTENT");
  expect(fallbackText).not.toContain("safe-note-tag");

  await app.paste("id:hub-composer-input", { text: "立即失败" });
  await app.waitUntil(() => app.enabled("id:hub-composer-send"), { timeout: 10000 });
  await app.press("id:hub-composer-send");
  await app.waitUntil(() => app.texts().some((text) => text.includes("本轮回复未完成，可继续留言或检查告警。")), { timeout: 10000 });
  expectCleanCopy(app.texts());
});

test("hub mind candidates hydrate from scene snapshot and promote or absorb persist remembered records", async () => {
  const app = await openWide();
  await app.press("id:harness-mind-hub");
  await app.waitUntil(() => app.shows("id:scene-memory-select-hub-local"), { timeout: 10000 });

  await app.paste("id:hub-composer-input", { text: "仅意图回复" });
  await app.waitUntil(() => app.enabled("id:hub-composer-send"), { timeout: 10000 });
  await app.press("id:hub-composer-send");
  await app.waitUntil(() => app.texts().some((text) => text.includes("已收到，正在安排……")), { timeout: 10000 });
  await app.waitUntil(() => app.texts().includes("0 条新经验待点头"), { timeout: 10000 });
  expect(app.shows("id:rail-badge-memory")).toBe(false);

  await app.paste("id:hub-composer-input", { text: "记住：发布前先跑单测" });
  await app.waitUntil(() => app.enabled("id:hub-composer-send"), { timeout: 10000 });
  await app.press("id:hub-composer-send");
  await app.waitUntil(() => app.texts().some((text) => text.includes("好的，我记下了。")), { timeout: 10000 });
  await app.waitUntil(() => app.texts("id:rail-badge-memory")[0] === "1", { timeout: 10000 });

  await app.press("id:scene-memory-select-hub-local");
  await app.waitUntil(() => app.shows("id:memory-panel-drawer"), { timeout: 10000 });
  await app.waitUntil(() => app.texts("id:memory-pending-section").join("\n").includes("发布前先跑单测"), { timeout: 10000 });
  await app.waitUntil(() => app.enabled("id:memory-keep-all"), { timeout: 10000 });
  await app.press("id:memory-promote-cand-hub-1");
  await app.waitUntil(() => app.texts("id:memory-kept-section").join("\n").includes("发布前先跑单测"), { timeout: 10000 });
  expect(app.shows("id:memory-candidate-cand-hub-1")).toBe(false);

  await app.paste("id:hub-composer-input", { text: "记住：提交前检查变更" });
  await app.waitUntil(() => app.enabled("id:hub-composer-send"), { timeout: 10000 });
  await app.press("id:hub-composer-send");
  await app.waitUntil(() => app.enabled("id:memory-keep-all"), { timeout: 10000 });
  await app.press("id:memory-keep-all");
  await app.waitUntil(() => app.texts("id:memory-kept-section").join("\n").includes("提交前检查变更") && app.texts("id:memory-kept-section").join("\n").includes("发布前先跑单测"), { timeout: 10000 });
  await app.waitUntil(() => !app.enabled("id:memory-keep-all"), { timeout: 10000 });
  expect(app.texts("id:console-header-title")).toEqual(["全局画布"]);
});

test("R-CANVAS-STAY: canvas memory card and node clicks stay on canvas with zoom context, and list inspect keeps list with side preview", async () => {
  const app = await openWide();
  await createFactoryViaUi(app, "驻留画布工厂");
  await app.waitUntil(() => app.shows("id:scene-actor-select-factory-1:wk-1"), { timeout: 10000 });
  expect(app.shows("id:scene-factory-strip")).toBe(false);
  expect(app.shows("id:scene-footer-bar")).toBe(false);
  expect(app.count("id:statusbar-zoom")).toBe(0);

  await app.wheel("id:scene-canvas-viewport", { y: -100 });
  await app.waitUntil(() => app.texts("id:scene-zoom-readout")[0] !== "100%", { timeout: 10000 });
  const zoomAfterWheel = app.texts("id:scene-zoom-readout")[0];
  expect(app.count("id:scene-zoom-readout")).toBe(1);
  const dashboardBefore = app.layout("id:scene-dashboard");
  expect(dashboardBefore).not.toBeNull();

  await enterActorSubCanvas(app, "factory-1:wk-1");
  await app.waitUntil(() => app.shows("id:scene-memory-select-factory-1"), { timeout: 10000 });
  expect(app.texts("id:console-header-title")).toEqual(["全局画布"]);
  expect(app.shows("id:scene-dashboard")).toBe(true);
  expect(app.layout("id:scene-dashboard")?.width).toBe(dashboardBefore!.width);
  expect(app.texts("id:scene-zoom-readout")[0]).toBe(zoomAfterWheel);

  await app.press("id:scene-memory-select-factory-1");
  await app.waitUntil(() => app.shows("id:memory-panel-drawer"), { timeout: 10000 });
  expect(app.texts("id:console-header-title")).toEqual(["全局画布"]);
  expect(app.shows("id:scene-dashboard")).toBe(true);
  expect(app.shows("id:memory-scope-all")).toBe(false);
  expect(app.layout("id:scene-dashboard")!.width).toBeLessThan(dashboardBefore!.width);
  expect(app.texts("id:scene-zoom-readout")[0]).toBe(zoomAfterWheel);

  await app.press("id:inspector-close");
  await app.waitUntil(() => !app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  expect(app.texts("id:console-header-title")).toEqual(["全局画布"]);

  await app.press("id:scene-actor-select-factory-1:wk-1");
  await app.waitUntil(() => app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  expect(app.shows("id:brief-identity")).toBe(true);
  expect(app.shows("id:memory-panel-drawer")).toBe(false);
  expect(app.texts("id:console-header-title")).toEqual(["全局画布"]);
  expect(app.texts("id:scene-zoom-readout")[0]).toBe(zoomAfterWheel);

  await app.press("id:inspector-close");
  await app.waitUntil(() => !app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  expect(app.layout("id:scene-dashboard")?.width).toBe(dashboardBefore!.width);
  await app.press("id:rail-item-list");
  await app.waitUntil(() => app.shows("id:list-fallback-view"), { timeout: 10000 });
  await app.press("id:list-inspect-factory-1:wk-1");
  await app.waitUntil(() => app.shows("id:brief-identity"), { timeout: 10000 });
  // List inspect opens the right-side preview and stays in the list view (no forced canvas jump).
  expect(app.texts("id:console-header-title")).toEqual(["清单视图"]);
  expect(app.shows("id:list-fallback-view")).toBe(true);
  expect(app.shows("id:node-inspector-drawer")).toBe(true);
  await app.press("id:inspector-close");
  await app.waitUntil(() => !app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  expect(app.texts("id:console-header-title")).toEqual(["清单视图"]);
  expect(app.shows("id:list-fallback-view")).toBe(true);

  await app.press("id:list-mind-factory-1:wk-1");
  await app.waitUntil(() => app.shows("id:memory-panel-drawer"), { timeout: 10000 });
  expect(app.shows("id:node-inspector-drawer")).toBe(true);
  expect(app.texts("id:console-header-title")).toEqual(["清单视图"]);
  expect(app.shows("id:list-fallback-view")).toBe(true);
  expectCleanCopy(app.texts());

  await app.press("id:inspector-close");
  await app.waitUntil(() => !app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  await app.press("id:rail-item-canvas");
  await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 10000 });
  await app.press("id:scene-reset-canvas");
  await app.waitUntil(() => app.texts("id:scene-zoom-readout")[0] === "100%", { timeout: 10000 });
  await app.press("id:scene-zoom-in");
  await app.waitUntil(() => app.texts("id:scene-zoom-readout")[0] === "112%", { timeout: 10000 });
  await app.press("id:scene-fit-canvas");
  await app.waitUntil(() => {
    const readout = app.texts("id:scene-zoom-readout")[0] ?? "";
    return readout.endsWith("%") && Number.parseInt(readout, 10) <= 100;
  }, { timeout: 10000 });
});

test("reconcilePendingHandbacks keeps a non-taking-over petCue while clearing pending handback", async () => {
  const app = await openWide();
  await app.press("id:harness-takeover-snapshot");
  await app.waitUntil(() => app.shows("id:scene-actor-select-factory-1:wk-1"), { timeout: 10000 });
  await app.press("id:harness-herdr-ok");
  await app.press("id:scene-actor-select-factory-1:wk-1");
  await app.waitUntil(() => app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  await takeOverViaDrawer(app);

  await app.press("id:harness-takeover-snapshot-stale");
  await app.press("id:taking-over-hand-back");
  await app.waitUntil(() => app.texts("id:inspector-action-notice").join("\n").includes("交还请求已发送，等待场景刷新确认。"), { timeout: 10000 });

  await app.press("id:rail-item-pet");
  await app.waitUntil(() => app.shows("id:pet-popover"), { timeout: 10000 });
  expect(app.texts("id:pet-popover-cue")).toEqual(["你正在亲自处理"]);

  // Fresh snapshot now confirms the handback while a collaboration event moves petCue off taking_over.
  await app.press("id:harness-takeover-snapshot-stale");
  await app.press("id:harness-emit-collab");
  await app.waitUntil(() => app.texts("id:inspector-action-notice").join("\n").includes("已交还给团队继续处理。"), { timeout: 10000 });
  expect(app.texts("id:pet-popover-cue")).toEqual(["团队配合中"]);
  expect(app.texts("id:hub-composer-status").join("\n")).toContain("已交还给团队继续处理。");

  await app.press("id:pet-popover-close");
  await app.press("id:harness-herdr-ok");
});

test("console keeps the hub chief dispatch target aligned with the selected factory", async () => {
  const app = await openWide();
  await createFactoryViaUi(app, "选择工厂甲");
  await createFactoryViaUi(app, "选择工厂乙");
  await app.waitUntil(() => app.texts("id:exit-port-log").join("").includes("选厂:hub-1:factory-2"), { timeout: 10000 });
  await app.waitUntil(() => app.shows("id:scene-actor-select-factory-1:wk-1"), { timeout: 10000 });
  await app.press("id:scene-actor-select-factory-1:wk-1");
  await app.waitUntil(() => app.texts("id:exit-port-log").join("").includes("选厂:hub-1:factory-1"), { timeout: 10000 });
});

test("hub switch resets the previous hub chief selected factory", async () => {
  const app = await openWide();
  await createFactoryViaUi(app, "切换工厂甲");
  await app.waitUntil(() => app.texts("id:exit-port-log").join("").includes("选厂:hub-1:factory-1"), { timeout: 10000 });
  await app.press("id:harness-scene-hub");
  await app.waitUntil(() => { const log = app.texts("id:exit-port-log").join(""); const selectedIdx = log.lastIndexOf("选厂:hub-1:factory-1"); const resetIdx = log.lastIndexOf("选厂:hub-1:none"); return selectedIdx >= 0 && resetIdx > selectedIdx; }, { timeout: 10000 });
  await app.waitUntil(() => app.shows("id:scene-actor-select-factory-1:wk-1"), { timeout: 10000 });
  await enterActorSubCanvas(app, "factory-1:wk-1");
  await app.waitUntil(() => app.shows("id:scene-memory-select-factory-1"), { timeout: 10000 });
  await app.press("id:scene-memory-select-factory-1");
  await app.waitUntil(() => app.shows("id:memory-panel-drawer"), { timeout: 10000 });
  expect(app.texts("id:memory-scope-factory-1")).toContain("场景工厂");
});

test("repo mount panel defaults binding to the selected factory and shows its name", async () => {
  const app = await openWide();
  await createFactoryViaUi(app, "仓库工厂甲");
  await createFactoryViaUi(app, "仓库工厂乙");
  await app.press("id:rail-item-repos");
  await app.waitUntil(() => app.shows("id:repo-mount-panel"), { timeout: 10000 });
  expect(app.accessibility("id:repo-bind-factory-factory-2")).toMatchObject({ selected: true });
  await app.paste("id:repo-path-input", { text: "/tmp/console-repo" });
  await app.press("id:repo-attach");
  await app.waitUntil(() => app.shows("id:repo-row-repo_console"), { timeout: 10000 });
  await app.waitUntil(() => app.texts("id:repo-binding-repo_console").join("").includes("所属项目：仓库工厂乙"), { timeout: 10000 });
  await app.press("id:rail-item-canvas");
  await app.waitUntil(() => !app.shows("id:repo-mount-panel"), { timeout: 10000 });
});

test("fallback projectSceneIr decision never fabricates bundleId or prRef in Layer 2", async () => {
  const app = await openWide();
  await createFactoryViaUi(app, "回退拍板工厂");
  await sendComposer(app, "请处理这条告警");
  await app.clear("id:hub-composer-input");

  await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 10000 });
  expect(app.count("id:scene-decision-section")).toBe(0);
  expect(app.count("id:scene-decision-alarm-1")).toBe(0);

  await app.press("id:rail-item-list");
  await app.waitUntil(() => app.shows("id:list-pending-l2"), { timeout: 10000 });
  await app.waitUntil(() => app.texts("id:list-pending-l2").join("\n").includes("回退拍板工厂：有一件事等你拿主意"), { timeout: 10000 });
  await app.press("id:detail-mode-toggle");
  await app.waitUntil(() => app.shows("id:list-module-view") && app.texts("id:statusbar-quiet").join("").includes("静默"), { timeout: 10000 });
  const decisionBody = app.texts("id:list-module-view").join("\n");
  expect(app.shows("id:list-jump-l2-alarm-1")).toBe(true);
  expect(decisionBody).not.toContain("bundle-abc");
  expect(decisionBody).not.toContain("#42");
});

test("ForemanConsole sceneRendererId swaps themes via registerSceneRenderer with full v0.8 IR and restores default on unregister", async () => {
  const app = await open(ENTRY, {
    platform: "macos",
    width: 1360,
    height: 860,
    storage: { "mstar.w2.sceneRendererId": "w2-v08-theme-swap" },
  });
  await app.waitUntil(() => app.shows("id:w2-v08-custom-theme"), { timeout: 15000 });
  expect(app.count("id:scene-dashboard")).toBe(0);
  expect(app.texts("id:w2-theme-registry-probe").join("")).toContain("w2-v08-theme-swap:w2-v08-theme-swap");

  const initial = JSON.parse(app.texts("id:w2-v08-custom-payload").join(""));
  expect(initial.ir.factories[0].repos).toEqual([
    { repoHandle: "repo-core", displayName: "core-app", defaultBranch: "main", path: "/work/core" },
    { repoHandle: "repo-ui", displayName: "ui-app", defaultBranch: "feat/ui", path: "/work/ui" },
  ]);
  expect(initial.ir.factories[0].harnessSummary).toEqual({
    activeWorkflows: 2, pendingBundleCount: 3, pendingDecisionCount: 1,
    updatedAtMs: 1_735_193_000_000, source: "snapshot",
  });
  expect(initial.ir.memories[0].mcpBinaryAvailable).toBe(true);
  expect(initial.ir.memories[0].mcpCommandHint).toBe("mstar-mcp --serve");
  expect(initial.ir.decisions[0].source).toBe("outbox");
  expect(initial.ir.decisions[0].targetAlias).toBe("@chief-v08");
  for (const actionType of Object.values(initial.actionTypes)) expect(actionType).toBe("function");
  expect(initial.detailMode).toBe(false);

  await app.press("id:harness-emit-v08-event");
  await app.waitUntil(() => {
    const text = app.texts("id:w2-v08-custom-payload").join("");
    return text.includes("ev-v08-swap") && text.includes("chief_route");
  }, { timeout: 10000 });
  const withEvent = JSON.parse(app.texts("id:w2-v08-custom-payload").join(""));
  expect(withEvent.events).toContainEqual({
    id: "ev-v08-swap", kind: "exchange_observed", exchangeKind: "report", protocol: "chief_route",
  });

  await app.press("id:w2-unregister-theme");
  await app.waitUntil(
    () => app.shows("id:scene-dashboard") && app.texts("id:w2-theme-registry-probe").join("") === "default:factory-soft-dashboard",
    { timeout: 15000 },
  );
  expect(app.count("id:w2-v08-custom-theme")).toBe(0);
});

test("populated full ForemanConsole renders topbar, p2 Canvas and chief timeline and captures PNG", async () => {
  const app = await open(ENTRY, {
    platform: "macos",
    width: 1600,
    height: 1000,
    storage: { "mstar.p2.fullConsoleCapture": "1" },
  });
  await app.setViewport(1600, 1000);
  await app.waitUntil(() => app.shows("id:workbench-topbar") && app.shows("id:scene-dashboard") && app.shows("id:hub-assistant-panel"), { timeout: 15000 });
  await app.waitUntil(() => app.shows("id:scene-cross-zone-edges"), { timeout: 10000 });
  for (const machineId of ["local", "local-mini", "gcp-vps"]) {
    expect(app.shows(`id:scene-zone-${machineId}`)).toBe(true);
  }
  // v0.7 populated fixture: cross-machine collab pairs render arcs and count capsules.
  const crossZoneSummary = app.accessibility("id:scene-cross-zone-edges")?.value ?? "";
  expect(crossZoneSummary).toContain("pairs=4");
  expect(crossZoneSummary).toContain("p2-orche::p2-taking");
  expect(crossZoneSummary).toContain("p2-mini-visual::p2-orche");
  expect(app.shows("id:scene-collab-pill-p2-orche-p2-taking")).toBe(true);
  expect(app.texts("id:scene-collab-pill-p2-orche-p2-taking").join(" ")).toContain("5");
  // Level 0 renders only Foreman cards; child process and project memory live in Level 1.
  for (const actorId of ["p2-orche", "p2-mini-visual", "p2-mini-bench", "p2-taking"]) {
    expect(app.shows(`id:scene-actor-${actorId}`)).toBe(true);
  }
  expect(app.count("id:scene-actor-p2-color")).toBe(0);
  expect(app.count("id:scene-memory-select-factory-1")).toBe(0);
  const level0Text = app.texts().join("\n");
  for (const alias of ["@factory", "@mini-visual", "@mini-bench", "@vps-relay"]) {
    expect(level0Text).toContain(alias);
  }
  for (const duty of ["总控与协作编排", "远程预览联调", "预览基准耗时核对", "跨机中继值守"]) {
    expect(level0Text).toContain(duty);
  }
  expect(app.texts()).toContain("⏸ 已暂停自动推进，等你处理完再交还给团队");
  // Clean p2 task cards without inline action buttons.
  expect(app.count("id:scene-actor-takeover-p2-color")).toBe(0);
  expect(app.count("id:scene-actor-preview-p2-orche")).toBe(0);
  expect(app.count("id:scene-decision-jump-d-full-1")).toBe(0);

  // Level 1 drill exposes the child cards and the project memory card.
  await app.press("id:scene-subteam-pill-p2-orche");
  await app.waitUntil(() => app.shows("id:scene-subcanvas-stage") && app.shows("id:scene-memory-select-factory-1"), { timeout: 10000 });
  expect(app.texts().join("\n")).toContain("移动端配色核对");
  await app.press("id:scene-crumb-global");
  await app.waitUntil(() => app.shows("id:scene-zones-grid") && app.count("id:scene-subcanvas-breadcrumb") === 0, { timeout: 10000 });

  // Exactly one attention filter remains in the topbar; the canvas HUD no longer duplicates it.
  expect(app.shows("id:attention-locate")).toBe(true);
  expect(app.count("id:scene-toggle-attention")).toBe(0);
  expect(app.count("id:console-attention-bar")).toBe(0);

  // Right resident chief panel shows seeded chief timeline and pending L2 decision card.
  await app.waitUntil(() => app.shows("id:l2-card-alarm-1"), { timeout: 10000 });
  expect(app.texts("id:hub-assistant-panel").join("\n")).toContain("跨引擎复核也在并行推进");
  expect(app.texts("id:hub-assistant-panel").join("\n")).toContain("夜间巡检已标为你正在亲自处理");

  const outPath = process.env["MSTAR_FULL_CONSOLE_PNG_PATH"] ?? ".nsh/test/p2-console-full.png";
  try {
    const bytes = await app.screenshot(outPath);
    expect(bytes.byteLength).toBeGreaterThan(1000);
    expect(Array.from(bytes.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
  } catch (error) {
    if (!String(error).includes("needs a real platform")) throw error;
  }
});

test("topbar project switcher scopes canvas and hub to one factory and returns to 全部项目", async () => {
  const app = await open(ENTRY, {
    platform: "macos",
    width: 1600,
    height: 1000,
    storage: { "mstar.p2.fullConsoleCapture": "1" },
  });
  await app.setViewport(1600, 1000);
  await app.waitUntil(
    () => app.shows("id:workbench-topbar") && app.shows("id:scene-actor-select-p2-orche"),
    { timeout: 15000 },
  );
  expect(app.shows("id:project-switcher")).toBe(true);
  expect(app.texts("id:project-switcher").join("")).toContain("全部项目");

  await app.press("id:project-switcher");
  await app.waitUntil(() => app.shows("id:project-switcher-menu"), { timeout: 10000 });
  expect(app.shows("id:project-switch-all")).toBe(true);
  expect(app.texts("id:project-switch-all").join("")).toContain("全部项目");
  expect(app.texts("id:project-switch-factory-1").join("")).toContain("一号项目");
  expect(app.texts("id:project-switch-factory-2").join("")).toContain("二号项目");
  expect(app.accessibility("id:project-switch-all")?.selected).toBe(true);

  await app.press("id:project-switch-factory-2");
  await app.waitUntil(() => !app.shows("id:project-switcher-menu"), { timeout: 5000 });
  await app.waitUntil(() => app.texts("id:project-switcher").join("").includes("二号项目"), { timeout: 10000 });
  // Canvas focus and the hub chief scope follow the selected factory.
  await app.waitUntil(
    () => app.shows("id:scene-actor-select-p2-mini-visual") && !app.shows("id:scene-actor-select-p2-orche"),
    { timeout: 10000 },
  );
  await app.waitUntil(
    () => /选厂:[^:]+:factory-2/.test(app.texts("id:exit-port-log").join("")),
    { timeout: 10000 },
  );

  await app.press("id:project-switcher");
  await app.waitUntil(() => app.shows("id:project-switcher-menu"), { timeout: 10000 });
  await app.press("id:project-switch-all");
  await app.waitUntil(() => !app.shows("id:project-switcher-menu"), { timeout: 5000 });
  await app.waitUntil(() => app.texts("id:project-switcher").join("").includes("全部项目"), { timeout: 10000 });
  await app.waitUntil(
    () => app.shows("id:scene-actor-select-p2-orche") && app.shows("id:scene-actor-select-p2-mini-visual"),
    { timeout: 10000 },
  );
});

test("stage refusal banner renders RATE_LIMITED recovery bar and retries remembered prompt", async () => {
  const app = await openWide();

  await app.press("id:harness-inject-refusal");
  await app.waitUntil(() => app.shows("id:stage-refusal-banner"), { timeout: 10000 });
  expect(app.texts("id:stage-refusal-summary").join("")).toContain("服务繁忙，进度已保留。");
  expect(app.shows("id:stage-refusal-detail")).toBe(false);
  expect(app.texts("id:stage-refusal-banner").join("")).not.toContain("RATE_LIMITED");
  expect(app.shows("id:stage-refusal-retry")).toBe(false);
  expect(app.texts("id:stage-refusal-guidance").join("")).toContain("请重新发送上一条消息。");
  expectCleanCopy(app.texts());

  await app.press("id:detail-mode-toggle");
  await app.waitUntil(() => app.shows("id:stage-refusal-detail"), { timeout: 10000 });
  expect(app.texts("id:stage-refusal-detail").join("")).toContain("RATE_LIMITED");
  expect(app.texts("id:stage-refusal-detail").join("")).toContain("可安全重试");
  await app.press("id:detail-mode-toggle");
  await app.waitUntil(() => !app.shows("id:stage-refusal-detail"), { timeout: 10000 });

  await app.press("id:stage-refusal-dismiss");
  await app.waitUntil(() => !app.shows("id:stage-refusal-banner"), { timeout: 10000 });

  await app.paste("id:hub-composer-input", { text: "先核对限流恢复" });
  await app.press("id:hub-composer-send");
  await app.waitUntil(() => app.texts("id:probe-console-send-log").join("").startsWith("1|"), { timeout: 10000 });
  expect(app.value("id:hub-composer-input")).toBe("");

  await app.press("id:harness-inject-refusal");
  await app.waitUntil(() => app.shows("id:stage-refusal-retry"), { timeout: 10000 });
  expect(app.texts("id:stage-refusal-banner").join("")).toContain("服务繁忙，进度已保留。");
  expect(app.texts("id:stage-refusal-banner").join("")).toContain("收起");

  await app.press("id:stage-refusal-retry");
  await app.waitUntil(() => !app.shows("id:stage-refusal-banner"), { timeout: 10000 });
  expect(app.texts("id:probe-console-send-log").join("")).toBe("2|先核对限流恢复,先核对限流恢复");
  expect(app.texts("id:probe-refusal-state").join("")).toContain("cleared:1 live:0");
  expectCleanCopy(app.texts());
});

test("stage refusal banner omits retry for non-retryable notices and keeps banner on failed retry", async () => {
  const app = await openWide();

  await app.press("id:harness-inject-refusal-nonretryable-rl");
  await app.waitUntil(() => app.shows("id:stage-refusal-banner"), { timeout: 10000 });
  expect(app.texts("id:stage-refusal-summary").join("")).toBe("服务繁忙，进度已保留。");
  expect(app.shows("id:stage-refusal-retry")).toBe(false);
  expect(app.texts("id:stage-refusal-guidance").join("")).toContain("请调整后重新发送。");

  await app.press("id:stage-refusal-dismiss");
  await app.waitUntil(() => !app.shows("id:stage-refusal-banner"), { timeout: 10000 });

  await app.paste("id:hub-composer-input", { text: "重试目标指令" });
  await app.press("id:hub-composer-send");
  await app.waitUntil(() => app.texts("id:probe-console-send-log").join("").startsWith("1|"), { timeout: 10000 });

  await app.press("id:harness-console-fail");
  await app.press("id:harness-inject-refusal");
  await app.waitUntil(() => app.shows("id:stage-refusal-retry"), { timeout: 10000 });
  await app.press("id:stage-refusal-retry");
  await app.waitUntil(() => app.shows("id:stage-refusal-retry-error"), { timeout: 10000 });
  expect(app.shows("id:stage-refusal-banner")).toBe(true);
  expect(app.shows("id:stage-refusal-retry")).toBe(true);
  expect(app.texts("id:stage-refusal-retry-error").join("")).toBe("重试未完成，请稍后重试。");
  expect(app.texts("id:probe-console-send-log").join("")).toBe("2|重试目标指令,重试目标指令");
  expect(app.texts("id:probe-refusal-state").join("")).toContain("cleared:0 live:1");
  expectCleanCopy(app.texts());
});

async function expectDispatchedRefusalRetryKeepsBanner(steerButtonId: string | null) {
  const app = await openWide();
  if (steerButtonId !== null) await app.press(steerButtonId);

  await app.paste("id:hub-composer-input", { text: "已派发原始任务" });
  await app.press("id:hub-composer-send");
  await app.waitUntil(() => app.texts("id:probe-console-send-log").join("").startsWith("1|"), { timeout: 10000 });

  await app.press("id:harness-inject-refusal-dispatched");
  await app.waitUntil(() => app.shows("id:stage-refusal-retry"), { timeout: 10000 });
  await app.press("id:stage-refusal-retry");
  await app.waitUntil(() => app.shows("id:stage-refusal-retry-error") && app.enabled("id:stage-refusal-retry"), { timeout: 10000 });

  expect(app.shows("id:stage-refusal-banner")).toBe(true);
  expect(app.texts("id:stage-refusal-retry-error").join("")).toBe("重试未完成，请稍后重试。");
  expect(app.texts("id:probe-console-send-log").join("")).toBe("1|已派发原始任务");
  expect(app.texts("id:probe-steer-log").join("")).toBe("0|");
  expect(app.texts("id:probe-refusal-state").join("")).toContain("cleared:0 live:1");
  expectCleanCopy(app.texts());
}

test("promptDispatched refusal with steerChief present never re-injects prompt or fakes success", async () => {
  await expectDispatchedRefusalRetryKeepsBanner("id:harness-steer-chief");
});

test("promptDispatched refusal with steerActor only never mis-addresses factory id or clears banner", async () => {
  await expectDispatchedRefusalRetryKeepsBanner("id:harness-steer-actor");
});

test("promptDispatched refusal without steer methods keeps banner and zero clears", async () => {
  await expectDispatchedRefusalRetryKeepsBanner(null);
});

test("drawer retry through real console retry wiring clears hub refusal exactly once on success only", async () => {
  const app = await openWide();
  await createFactoryWithActor(app, "抽屉重试工厂");

  await app.paste("id:hub-composer-input", { text: "抽屉限流恢复指令" });
  await app.press("id:hub-composer-send");
  await app.waitUntil(() => app.texts("id:probe-console-send-log").join("").startsWith("1|") && app.value("id:hub-composer-input") === "", { timeout: 10000 });

  await app.press("id:scene-actor-select-factory-1:wk-1");
  await app.waitUntil(() => app.shows("id:node-inspector-drawer"), { timeout: 10000 });

  await app.press("id:harness-steer-actor");
  await app.paste("id:steer-input", { text: "抽屉补充指示" });
  await app.press("id:steer-send");
  await app.waitUntil(() => app.texts("id:probe-steer-log").join("").includes("actor:wk-1:"), { timeout: 10000 });
  expect(app.texts("id:probe-steer-log").join("")).toBe("1|actor:wk-1:抽屉补充指示");

  await app.press("id:harness-inject-refusal");
  await app.waitUntil(() => app.shows("id:refusal-retry") && app.shows("id:stage-refusal-retry"), { timeout: 10000 });

  await app.press("id:harness-console-fail");
  await app.press("id:refusal-retry");
  await app.waitUntil(() => app.shows("id:refusal-retry-error") && app.enabled("id:refusal-retry"), { timeout: 10000 });
  expect(app.shows("id:refusal-banner")).toBe(true);
  expect(app.shows("id:stage-refusal-banner")).toBe(true);
  expect(app.texts("id:probe-refusal-state").join("")).toContain("cleared:0 live:1");

  await app.press("id:harness-console-fail");
  await app.press("id:refusal-retry");
  await app.waitUntil(() => !app.shows("id:refusal-banner") && app.texts("id:probe-refusal-state").join("").includes("cleared:1 live:0"), { timeout: 10000 });
  expect(app.shows("id:stage-refusal-banner")).toBe(false);
  expect(app.texts("id:probe-console-send-log").join("")).toBe(
    "3|抽屉限流恢复指令,抽屉限流恢复指令,抽屉限流恢复指令",
  );
  expectCleanCopy(app.texts());
});

test("single topbar attention filter locates attention, drills into sub-canvas and card @他 fills assistant composer", async () => {
  const app = await openWide();
  await app.press("id:harness-collab-alias");
  await app.waitUntil(
    () => app.shows("id:scene-actor-select-c-orche") && app.shows("id:attention-locate"),
    { timeout: 15000 },
  );
  // Exactly one attention filter remains: the topbar control, not a second canvas/dock filter.
  expect(app.count("id:console-attention-bar")).toBe(0);
  expect(app.count("id:scene-toggle-attention")).toBe(0);
  expect(app.texts("id:attention-locate").join("")).toContain("2 项需关注 · 点击定位");
  expect(app.shows("id:attention-drill")).toBe(true);
  expect(app.texts("id:attention-drill").join("")).toContain("深入子画布 ↗");
  expect(app.shows("id:scene-actor-c-mind")).toBe(true);

  await app.press("id:attention-locate");
  await app.waitUntil(
    () => (app.viewStyle("id:scene-actor-c-mind")?.effectiveOpacity ?? 1) < 0.5 && app.shows("id:scene-actor-c-orche"),
    { timeout: 10000 },
  );
  expect(app.accessibility("id:attention-locate")?.selected).toBe(true);
  expect(app.shows("id:scene-actor-c-mind")).toBe(true);
  expect(app.viewStyle("id:scene-actor-c-mind")?.effectiveOpacity).toBeCloseTo(0.18, 5);
  expect(app.viewStyle("id:scene-actor-c-harness")?.effectiveOpacity).toBeCloseTo(0.18, 5);
  expect(app.viewStyle("id:scene-actor-c-orche")?.effectiveOpacity).toBeCloseTo(1, 5);
  expect(app.shows("id:scene-actor-c-taking")).toBe(true);
  expect(app.shows("id:scene-subteam-pill-c-orche")).toBe(true);
  const focusSummary = app.accessibility("id:scene-cross-zone-edges")?.value ?? "";
  expect(focusSummary).toContain("focus=1");
  expect(focusSummary).toContain("dash=4 4");
  expect(focusSummary).toContain("pairs=1");
  expect((/dimKeys=([^;]*)/.exec(focusSummary)?.[1] ?? "")).not.toContain("c-mind::c-orche");

  await app.press("id:attention-locate");
  await app.waitUntil(() => Math.abs((app.viewStyle("id:scene-actor-c-mind")?.effectiveOpacity ?? 0) - 1) < 0.001, { timeout: 10000 });
  expect(app.accessibility("id:attention-locate")?.selected).toBe(false);

  await app.hover("id:scene-actor-c-mind");
  await app.waitUntil(() => app.shows("id:scene-actor-at-c-mind"), { timeout: 5000 });
  await app.press("id:scene-actor-at-c-mind");
  await app.waitUntil(() => app.value("id:hub-composer-input") === "@mindcore ", { timeout: 10000 });

  await app.press("id:attention-drill");
  await app.waitUntil(
    () => app.shows("id:scene-subcanvas-breadcrumb") && app.shows("id:scene-crumb-current"),
    { timeout: 10000 },
  );
  expect(app.texts("id:scene-crumb-current").join("")).toContain("@factory");
  await app.press("id:scene-crumb-global");
  await app.waitUntil(
    () => app.shows("id:scene-zones-grid") && !app.shows("id:scene-subcanvas-breadcrumb"),
    { timeout: 10000 },
  );
  expectCleanCopy(app.texts());
  expectLayer1NoJargon(app.texts());
});

test("collab arc opens drawer collaboration tab and follow fills composer; settings sync toggle wires through hub", async () => {
  const app = await openWide();
  await app.press("id:harness-collab-alias");
  await app.waitUntil(() => app.shows("id:scene-collab-pill-c-mind-c-orche"), { timeout: 15000 });
  await app.press("id:scene-collab-pill-c-mind-c-orche");
  await app.waitUntil(() => app.shows("id:node-inspector-drawer") && app.shows("id:exchange-list"), {
    timeout: 10000,
  });
  expect(app.accessibility("id:inspector-tab-collab")?.selected).toBe(true);
  expect(app.texts("id:exchange-list").join("\n")).toContain("检索快照进度同步");
  expect(app.texts("id:console-header-title")).toEqual(["全局画布"]);
  await app.waitUntil(() => app.shows("id:collab-follow"), { timeout: 10000 });
  await app.press("id:collab-follow");
  await app.waitUntil(() => app.value("id:hub-composer-input") === "@factory 跟进 ", { timeout: 10000 });
  await app.press("id:inspector-close");
  await app.waitUntil(() => !app.shows("id:node-inspector-drawer"), { timeout: 10000 });

  await app.press("id:rail-item-settings");
  await app.waitUntil(() => app.shows("id:hub-settings-view"), { timeout: 10000 });
  await app.press("id:settings-advanced-toggle");
  await app.waitUntil(() => app.shows("id:settings-hc-label-sync"), { timeout: 10000 });
  expect(app.accessibility("id:settings-hc-label-sync")).toMatchObject({
    role: "switch",
    checked: "true",
  });
  await app.press("id:settings-hc-label-sync");
  await app.waitUntil(
    () => app.accessibility("id:settings-hc-label-sync")?.checked === "false",
    { timeout: 10000 },
  );
  expect(app.texts("id:probe-collab-log").join(" ")).toContain("hc-sync:false");
  expectCleanCopy(outsideViewTexts(app, "id:hub-settings-view"));
  expectCleanCopy(app.texts("id:hub-settings-view"), ["DesignMe"]);
});

test("pair drawer fetches full history via listActorExchanges beyond recentExchanges preview slice", async () => {
  const app = await openWide();
  await app.press("id:harness-collab-alias");
  await app.waitUntil(() => app.shows("id:scene-collab-pill-c-mind-c-orche"), { timeout: 15000 });
  expect(app.texts("id:scene-collab-pill-c-mind-c-orche").join(" ")).toContain("5");
  await app.press("id:scene-collab-pill-c-mind-c-orche");
  await app.waitUntil(() => app.shows("id:node-inspector-drawer") && app.shows("id:exchange-list"), { timeout: 10000 });
  await app.waitUntil(() => app.texts("id:inspector-tab-collab").join("") === "协作往来 (5)", { timeout: 10000 });
  expect(app.texts("id:inspector-title").join("")).toBe("@mindcore ⇄ @factory");
  expect(app.texts("id:inspector-subtitle").join("")).toContain("5 条往来");
  const listText = app.texts("id:exchange-list").join("\n");
  for (const n of [1, 2, 3]) expect(listText).toContain(`超出预览切片的旧往来 ${n}`);
  expect(listText).toContain("检索快照进度同步");
  expect(app.texts("id:probe-collab-log").join(" ")).toContain("list:c-mind:500");
  expectCleanCopy(app.texts());
});

test("Level 1 external port drawer follows and jumps peer relative to owner for both ID orderings", async () => {
  const app = await openWide();
  await app.press("id:harness-collab-sub-ports");
  await app.waitUntil(() => app.shows("id:scene-actor-select-b-owner"), { timeout: 15000 });

  // Ordering 1: pair.actorAId = peer a-peer (< owner b-owner); pair.actorBId = owner b-owner.
  await app.press("id:scene-actor-select-b-owner", { position: { x: 30, y: 18 } });
  await app.press("id:scene-actor-select-b-owner", { position: { x: 30, y: 18 } });
  await app.waitUntil(
    () => app.shows("id:scene-subcanvas-breadcrumb") && app.texts("id:scene-crumb-current").join("").includes("@owner-b"),
    { timeout: 10000 },
  );
  if (app.shows("id:inspector-close")) await app.press("id:inspector-close");
  if (app.shows("id:stage-refusal-dismiss")) await app.press("id:stage-refusal-dismiss");
  await app.press("id:scene-ext-port-a-peer");
  await app.waitUntil(() => app.texts("id:collab-follow").join("") === "@peer-a 跟进", { timeout: 10000 });
  expect(app.texts("id:collab-open-peer").join("")).toBe("进入 @peer-a ↗");
  expect(app.texts().join("\n")).not.toContain("@owner-b 跟进");
  await app.press("id:collab-open-peer");
  await app.waitUntil(
    () =>
      app.shows("id:scene-subcanvas-breadcrumb") &&
      app.texts("id:scene-crumb-current").join("").includes("@peer-a") &&
      !app.shows("id:node-inspector-drawer"),
    { timeout: 10000 },
  );

  await app.press("id:scene-crumb-global");
  await app.waitUntil(() => app.shows("id:scene-zones-grid") && !app.shows("id:scene-subcanvas-breadcrumb"), { timeout: 10000 });

  // Ordering 2: pair.actorAId = peer z-peer (> owner a-owner); pair.actorBId = owner a-owner.
  await app.press("id:scene-actor-select-a-owner", { position: { x: 30, y: 18 } });
  await app.press("id:scene-actor-select-a-owner", { position: { x: 30, y: 18 } });
  await app.waitUntil(
    () => app.shows("id:scene-subcanvas-breadcrumb") && app.texts("id:scene-crumb-current").join("").includes("@owner-a"),
    { timeout: 10000 },
  );
  if (app.shows("id:inspector-close")) await app.press("id:inspector-close");
  if (app.shows("id:stage-refusal-dismiss")) await app.press("id:stage-refusal-dismiss");
  await app.press("id:scene-ext-port-z-peer");
  await app.waitUntil(() => app.texts("id:collab-follow").join("") === "@peer-z 跟进", { timeout: 10000 });
  expect(app.texts("id:collab-open-peer").join("")).toBe("进入 @peer-z ↗");
  expect(app.texts().join("\n")).not.toContain("@owner-a 跟进");
  await app.press("id:collab-open-peer");
  await app.waitUntil(
    () => app.texts("id:scene-crumb-current").join("").includes("@peer-z") && !app.shows("id:node-inspector-drawer"),
    { timeout: 10000 },
  );
});

test("real hub exchange_observed from hub-chief triggers target pulse on canvas via subscription", async () => {
  const app = await openWide();
  await app.press("id:harness-collab-alias");
  await app.waitUntil(() => app.shows("id:scene-collab-active-edges"), { timeout: 15000 });
  await app.press("id:harness-emit-hub-chief");
  await app.waitUntil(() => {
    const text = app.accessibility("id:scene-collab-active-edges")?.value ?? "";
    return text.includes("pulseNode=1") && text.includes("targetPulse=c-mind");
  }, { timeout: 10000 });
  const summary = app.accessibility("id:scene-collab-active-edges")?.value ?? "";
  expect((/active=([^;]*)/.exec(summary)?.[1] ?? "").split(",")).not.toContain("c-mind::c-orche");
  expect(app.texts("id:route-notice-title").join("")).toBe("");
});

test("drawer identity edit, external claim and sub-canvas entry wire through hub extensions", async () => {
  const app = await openWide();
  await app.press("id:harness-collab-alias");
  await app.waitUntil(() => app.shows("id:scene-actor-select-c-harness"), { timeout: 15000 });
  await app.press("id:scene-actor-select-c-harness");
  await app.waitUntil(
    () => app.shows("id:node-inspector-drawer") && app.shows("id:adopt-external-section"),
    { timeout: 10000 },
  );
  await openTechDetails(app);
  await app.clear("id:identity-duty-input");
  await app.paste("id:identity-duty-input", { text: "只读桥接" });
  await app.press("id:identity-save");
  await app.waitUntil(
    () => app.texts("id:probe-collab-log").join(" ").includes("identity:c-harness:harness:只读桥接"),
    { timeout: 10000 },
  );
  await app.press("id:adopt-external-btn");
  await app.waitUntil(
    () => app.texts("id:probe-collab-log").join(" ").includes("adopt:harness"),
    { timeout: 10000 },
  );
  await openTechDetails(app);
  await app.press("id:brief-open-subcanvas");
  await app.waitUntil(
    () => app.shows("id:scene-subcanvas-breadcrumb") && !app.shows("id:node-inspector-drawer"),
    { timeout: 10000 },
  );
  expect(app.texts("id:scene-crumb-current").join("")).toContain("@harness");
  await app.keyboard.press("escape");
  await app.waitUntil(
    () => app.shows("id:scene-zones-grid") && !app.shows("id:scene-subcanvas-breadcrumb"),
    { timeout: 10000 },
  );
});

test("@alias composer sends map four safe routing paths and fall back when W1 methods are absent", async () => {
  const app = await openWide();
  await app.press("id:harness-collab-alias");
  await app.waitUntil(() => app.shows("id:scene-actor-select-c-orche"), { timeout: 15000 });

  await sendComposer(app, "@mindcore 继续打包构建");
  await app.waitUntil(() => app.shows("id:route-notice-direct"), { timeout: 10000 });
  expect(app.texts("id:route-notice-title").join("")).toContain("已送达 @mindcore");
  expect(app.shows("id:route-notice-pulse")).toBe(true);
  expect(app.texts("id:route-notice-text").join("")).toContain("已写入协作记录，并在画布高亮目标。");
  expect(app.value("id:hub-composer-input")).toBe("");
  expect(app.texts("id:probe-collab-log").join(" ")).toContain("send:mindcore:@mindcore 继续打包构建");
  await app.waitUntil(() => {
    const text = app.accessibility("id:scene-collab-active-edges")?.value ?? "";
    return text.includes("pulseNode=1") && text.includes("targetPulse=c-mind");
  }, { timeout: 10000 });
  expect(
    (/active=([^;]*)/.exec(app.accessibility("id:scene-collab-active-edges")?.value ?? "")?.[1] ?? "").split(","),
  ).not.toContain("c-mind::c-orche");

  await sendComposer(app, "@io-fail 触发投递失败");
  await app.waitUntil(() => app.shows("id:route-notice-send-failed"), { timeout: 10000 });
  expect(app.texts("id:route-notice-title").join("")).toContain("未发送：@io-fail 投递未完成");
  expect(app.texts("id:route-notice-text").join("")).toContain("IO_FAILED");
  expect(app.texts("id:route-notice-title").join("")).not.toContain("找不到");
  await app.clear("id:hub-composer-input");

  await sendComposer(app, "@missing-label 触发标签缺失");
  await app.waitUntil(() => {
    const texts = app.texts("id:route-notice-text").join("");
    return app.shows("id:route-notice-send-failed") && texts.includes("WORKER_NOT_FOUND");
  }, { timeout: 10000 });
  expect(app.texts("id:route-notice-title").join("")).toContain("未发送：@missing-label 投递未完成");
  expect(app.shows("id:route-suggest-mindcore")).toBe(false);
  await app.clear("id:hub-composer-input");

  await sendComposer(app, "@harness 触发一轮桥接自检");
  await app.waitUntil(() => app.shows("id:route-notice-unadopted"), { timeout: 10000 });
  expect(app.texts("id:route-notice-title").join("")).toContain("尚未认领");
  expect(app.value("id:hub-composer-input")).toBe("@harness 触发一轮桥接自检");
  await app.press("id:route-adopt-and-send");
  await app.waitUntil(() => app.shows("id:route-notice-direct"), { timeout: 10000 });
  expect(app.texts("id:probe-collab-log").join(" ")).toContain("adopt:harness");
  expect(app.value("id:hub-composer-input")).toBe("");

  await sendComposer(app, "@vps-relay 同步状态");
  await app.waitUntil(() => app.shows("id:route-notice-taking-over"), { timeout: 10000 });
  expect(app.texts("id:route-notice-title").join("")).toContain("已暂缓发送至 @vps-relay");
  expect(app.value("id:hub-composer-input")).toBe("@vps-relay 同步状态");
  await app.press("id:route-follow-up-alias");
  await app.waitUntil(() => app.value("id:hub-composer-input") === "@vps-relay 跟进 ", {
    timeout: 10000,
  });

  await app.clear("id:hub-composer-input");
  await sendComposer(app, "@ghost 同步状态");
  await app.waitUntil(() => app.shows("id:route-notice-unknown"), { timeout: 10000 });
  expect(app.texts("id:route-notice-title").join("")).toContain("未发送：找不到 @ghost");
  expect(app.shows("id:route-suggest-mindcore")).toBe(true);
  await app.press("id:route-suggest-mindcore");
  await app.waitUntil(() => app.value("id:hub-composer-input") === "@mindcore ", { timeout: 10000 });

  await app.clear("id:hub-composer-input");
  await sendComposer(app, "@dup 同步状态");
  await app.waitUntil(() => app.shows("id:route-notice-ambiguous"), { timeout: 10000 });
  expect(app.texts("id:route-notice-title").join("")).toContain("存在多个匹配目标");
  expectCleanCopy(app.texts());
});

test("drawer and settings hc label sync share one host-owned state", async () => {
  const app = await openWide();
  await app.press("id:harness-collab-alias");
  await app.waitUntil(() => app.shows("id:scene-actor-select-c-orche"), { timeout: 15000 });
  await app.press("id:scene-actor-select-c-orche");
  await app.waitUntil(() => app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  await openTechDetails(app);
  await app.press("id:inspector-tab-brief");
  await app.waitUntil(() => app.texts("id:hc-label-sync-status")[0] === "开启", { timeout: 10000 });

  await app.press("id:hc-label-sync-toggle");
  await app.waitUntil(() => app.texts("id:hc-label-sync-status")[0] === "关闭", { timeout: 10000 });
  expect(app.texts("id:probe-collab-log").join(" ")).toContain("hc-sync:false");

  await app.press("id:inspector-close");
  await app.waitUntil(() => !app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  await app.press("id:rail-item-settings");
  await app.waitUntil(() => app.shows("id:hub-settings-view"), { timeout: 10000 });
  await app.press("id:settings-advanced-toggle");
  await app.waitUntil(() => app.shows("id:settings-hc-label-sync"), { timeout: 10000 });
  expect(app.accessibility("id:settings-hc-label-sync")?.checked).toBe("false");

  await app.press("id:settings-hc-label-sync");
  await app.waitUntil(() => app.accessibility("id:settings-hc-label-sync")?.checked === "true", { timeout: 10000 });
  await app.press("id:rail-item-canvas");
  await app.waitUntil(() => app.shows("id:scene-actor-select-c-orche"), { timeout: 10000 });
  await app.press("id:scene-actor-select-c-orche");
  await openTechDetails(app);
  await app.waitUntil(() => app.shows("id:hc-label-sync-status"), { timeout: 10000 });
  expect(app.texts("id:hc-label-sync-status")[0]).toBe("开启");
  expectCleanCopy(app.texts());
});

test("actors without routable alias do not offer or fill bogus title mentions", async () => {
  const app = await openWide();
  await app.press("id:harness-collab-no-alias");
  await app.waitUntil(() => app.shows("id:scene-actor-select-c-mind"), { timeout: 15000 });

  await app.hover("id:scene-actor-c-mind");
  await app.press("id:scene-actor-select-c-mind");
  await app.waitUntil(() => app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  await app.press("id:inspector-tab-brief");
  await app.waitUntil(() => app.texts("id:inspector-title").join("").length > 0, { timeout: 10000 });
  expect(app.shows("id:brief-footer-mention")).toBe(false);
  expect(app.shows("id:scene-actor-at-c-mind")).toBe(false);
  expect(app.value("id:hub-composer-input") ?? "").toBe("");
  expect(app.texts().join("\n")).not.toContain("@记忆库维护 发消息");

  await app.press("id:inspector-close");
  await app.waitUntil(() => !app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  await app.hover("id:scene-actor-c-orche");
  await app.waitUntil(() => app.shows("id:scene-actor-at-c-orche"), { timeout: 5000 });
  await app.press("id:scene-actor-at-c-orche");
  await app.waitUntil(() => app.value("id:hub-composer-input") === "@factory ", { timeout: 10000 });
  expectCleanCopy(app.texts());
});

test("settings hc label sync defaults on and shows unavailable notice when hub lacks the toggle", async () => {
  const app = await openWide();
  await app.press("id:rail-item-settings");
  await app.waitUntil(() => app.shows("id:hub-settings-view"), { timeout: 10000 });
  await app.press("id:settings-advanced-toggle");
  await app.waitUntil(() => app.shows("id:settings-hc-label-sync"), { timeout: 10000 });
  expect(app.accessibility("id:settings-hc-label-sync")?.checked).toBe("true");
  await app.press("id:settings-hc-label-sync");
  await app.waitUntil(() => app.shows("id:hub-unready-settings-notice"), { timeout: 10000 });
  expect(app.texts("id:hub-unready-settings-notice").join("")).toContain(
    "当前连接暂不支持切换 hc label 同步开关。",
  );
  expect(app.accessibility("id:settings-hc-label-sync")?.checked).toBe("true");
});

test("alias mention falls back to existing chief send when hub lacks sendToAlias", async () => {
  const app = await openWide();
  await createFactoryViaUi(app, "回退发送工厂");
  await sendComposer(app, "@harness 继续核对");
  await app.waitUntil(() => app.texts("id:probe-console-send-log").join("").startsWith("1|"), {
    timeout: 10000,
  });
  expect(app.texts("id:probe-console-send-log").join("")).toContain("@harness 继续核对");
  expect(app.shows("id:route-notice-direct")).toBe(false);
});

test("console identity and adopt handlers build hub requests with explicit empty factoryId for unbind", () => {
  const withFactory = buildConsoleIdentityUpsertRequest(
    { actorId: "a-1", alias: "lead", duty: "统筹", factoryId: "f-9" },
    "hc://local/a-1",
  );
  expect(withFactory).toEqual({
    actorId: "a-1", address: "hc://local/a-1", alias: "lead", duty: "统筹", factoryId: "f-9",
  });
  const withoutFactory = buildConsoleIdentityUpsertRequest(
    { actorId: "a-1", alias: "lead", duty: "统筹", factoryId: "" },
    "hc://local/a-1",
  );
  expect(withoutFactory).toEqual({
    actorId: "a-1", address: "hc://local/a-1", alias: "lead", duty: "统筹", factoryId: "",
  });
  expect(
    buildConsoleIdentityUpsertRequest({ actorId: "a-1", alias: "lead", duty: "统筹" }).factoryId,
  ).toBe("");

  expect(buildConsoleAdoptExternalRequest({ address: "hc://x", alias: "ext", factoryId: "f-8" })).toEqual({
    address: "hc://x", alias: "ext", factoryId: "f-8",
  });
  const unbound = buildConsoleAdoptExternalRequest({ address: "hc://x", factoryId: "" });
  expect(unbound).toEqual({ address: "hc://x", factoryId: "" });

  const actor = (id: string, factoryId: string, kind: SceneActorIR["kind"], role: SceneActorIR["role"]): SceneActorIR => ({
    id, address: id, machineId: "local", factoryId, kind, role, title: id, statusSummary: "",
    state: "working", takingOver: false, createdMs: null, updatedMs: null, hasMStarView: false,
  });
  expect(projectOrchestratorCounts([
    actor("o1", "f-1", "managed_orche", "orche"),
    actor("o2", "f-1", "external_hc", "orche"),
    actor("w1", "f-1", "managed_subagent", "pm"),
    actor("o3", "f-2", "managed_orche", "orche"),
  ])).toEqual({ "f-1": 2, "f-2": 1 });
});

test("repos page binds directories to projects and canvas additively renders project card with v0.7 cards intact", async () => {
  const app = await openWide();
  await createFactoryViaUi(app, "多目录项目");
  await app.waitUntil(() => app.shows(ACTOR), { timeout: 10000 });

  await app.press("id:rail-item-repos");
  await app.waitUntil(() => app.shows("id:repo-mount-panel"), { timeout: 10000 });
  expect(app.shows("id:repo-project-group-factory-1")).toBe(true);
  expect(app.texts("id:repo-project-counts-factory-1").join("")).toContain("0 个关联目录");

  await app.press("id:repo-launch-orche-factory-1");
  await app.waitUntil(() => app.shows("id:repo-launch-draft-factory-1"), { timeout: 10000 });
  // One click opens the draft for confirmation; with 0 repos mounted it blocks honestly instead of auto-filling.
  expect(app.value("id:hub-composer-input")).toBe("");
  expect(app.texts("id:repo-launch-empty-factory-1").join("")).toBe(
    "请先为该项目挂载至少一个代码仓库目录后再发起工头",
  );
  expect(app.enabled("id:repo-launch-confirm-factory-1")).toBe(false);

  await app.press("id:repo-attach-target-factory-1");
  expect(app.accessibility("id:repo-bind-factory-factory-1")).toMatchObject({ selected: true });
  await app.paste("id:repo-path-input", { text: "/tmp/repo-alpha" });
  await app.press("id:repo-attach");
  await app.waitUntil(() => app.shows("id:repo-row-repo_console"), { timeout: 10000 });
  await app.waitUntil(() => app.texts("id:repo-project-counts-factory-1").join("").includes("1 个关联目录"), { timeout: 10000 });
  expect(app.texts("id:repo-project-counts-factory-1").join("")).not.toContain("0 工头");

  await app.waitUntil(() => app.enabled("id:repo-launch-confirm-factory-1"), { timeout: 10000 });
  await app.press("id:repo-launch-confirm-factory-1");
  await app.waitUntil(
    () => app.value("id:hub-composer-input") === "新开工头推进项目「多目录项目」任务",
    { timeout: 10000 },
  );
  expect(app.texts("id:probe-console-send-log").join("")).toBe("0|");
  expect(app.shows("id:scene-actor-factory-1:wk-1")).toBe(true);

  await app.press("id:rail-item-repos");
  await app.waitUntil(() => app.shows("id:repo-mount-panel"), { timeout: 10000 });
  await app.press("id:rail-item-canvas");
  await app.waitUntil(() => app.shows("id:scene-project-card-factory-1"), { timeout: 10000 });
  expect(app.texts("id:scene-project-card-factory-1").join("\n")).toContain("多目录项目");
  expect(app.texts("id:scene-project-counts-factory-1").join("")).toContain("1 目录");
  expect(app.texts("id:scene-project-repos-factory-1").join("")).toContain("repo-alpha");
  expect(app.shows("id:scene-project-harness-factory-1")).toBe(false);
  expect(app.shows("id:scene-actor-factory-1:wk-1")).toBe(true);
  expectLayer1NoJargon(app.texts());
  expectCleanCopy(app.texts());
});

function sceneSnap(generatedAtMs: number): FactorySceneIR {
  return {
    schemaVersion: 1,
    generatedAtMs,
    machines: [],
    factories: [],
    actors: [],
    decisions: [],
    memories: [],
    summary: {
      activeFactories: 0, runningActors: 0, externalActors: 0, pendingDecisions: 0,
      takingOverActors: 0, blockedActors: 0, filteredNoiseCount: 0,
    },
  };
}

const sleepMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("I-000422 snapshot refresh guard discards slow stale responses by monotonic seq", async () => {
  const applied: string[] = [];
  const guard = createSceneSnapshotRefreshGuard({
    debounceMs: 20,
    applySnapshot: (snapshot) => applied.push(snapshot.generatedAtMs.toString()),
  });
  let resolveOld!: (value: FactorySceneIR) => void;
  let resolveNew!: (value: FactorySceneIR) => void;
  const pOld = guard.refreshNow(() => new Promise<FactorySceneIR>((r) => { resolveOld = r; }));
  const pNew = guard.refreshNow(() => new Promise<FactorySceneIR>((r) => { resolveNew = r; }));

  resolveNew(sceneSnap(300));
  expect(await pNew).toBe(true);
  resolveOld(sceneSnap(100));
  expect(await pOld).toBe(false);
  expect(applied).toEqual(["300"]);
  guard.dispose();
});

test("I-000422 scheduleRefresh coalesces event bursts and in-flight triggers into bounded fetches", async () => {
  const applied: number[] = [];
  let calls = 0;
  let releaseFirst!: () => void;
  const gateFirst = new Promise<void>((r) => { releaseFirst = r; });
  const guard = createSceneSnapshotRefreshGuard({
    debounceMs: 25,
    applySnapshot: (snapshot) => applied.push(snapshot.generatedAtMs),
  });
  const fetcher = async () => {
    calls += 1;
    const current = calls;
    if (current === 1) await gateFirst;
    return sceneSnap(100 + current);
  };

  for (let i = 0; i < 12; i++) guard.scheduleRefresh(fetcher);
  await sleepMs(5);
  expect(calls).toBe(0);
  for (let i = 0; i < 30 && calls === 0; i++) await sleepMs(10);
  expect(calls).toBe(1);

  for (let i = 0; i < 15; i++) guard.scheduleRefresh(fetcher);
  await sleepMs(30);
  expect(calls).toBe(1);

  releaseFirst();
  for (let i = 0; i < 40 && applied.length < 2; i++) await sleepMs(10);
  await sleepMs(40);
  expect(calls).toBe(2);
  expect(applied).toEqual([101, 102]);

  guard.scheduleRefresh(fetcher);
  guard.cancelPending();
  await sleepMs(50);
  expect(calls).toBe(2);
  guard.dispose();
});

test("sparse scene events still trigger debounced snapshot refreshes in console", async () => {
  const app = await openWide();
  await app.press("id:harness-takeover-snapshot");
  await app.waitUntil(() => app.shows("id:scene-actor-select-factory-1:wk-1"), { timeout: 10000 });
  await sleepMs(200);
  const snapshotCalls = () => {
    const match = /快照:(\d+)/.exec(app.texts("id:exit-port-log").join(""));
    return match === null ? 0 : Number(match[1]);
  };
  const before = snapshotCalls();
  await app.press("id:harness-emit-collab");
  await app.waitUntil(() => snapshotCalls() > before, { timeout: 10000 });
  const afterFirst = snapshotCalls();
  await app.press("id:harness-emit-collab");
  await app.waitUntil(() => snapshotCalls() > afterFirst, { timeout: 10000 });
});

test("external terminal tail prefers readActorTail, redacts secrets, bounds lines and reports honest errors", async () => {
  const calls: string[] = [];
  const secretText = [
    ...Array.from({ length: 45 }, (_, i) => `line-${i + 1}`),
    "\u001b[32mok end\u001b[0m",
    "token=supersecret123 api_key: abcdefgh12345",
    "sk-abcdefghijklmnop1234567890",
  ].join("\n");
  const hubWithActorTail = {
    readActorTail: async (input: { readonly address: string; readonly lines?: number }) => {
      calls.push(`actor:${input.address}:${input.lines}`);
      return { ok: true as const, value: { address: input.address, text: secretText } };
    },
    factoryExec: {
      readHcTerminalTail: async () => {
        calls.push("hcTail");
        return { ok: true as const, value: { address: "a", text: "should-not-use" } };
      },
    },
  } as unknown as SingleProcessHub;

  const tail = await readExternalTerminalTail(hubWithActorTail, " hc://term/1 ", undefined, 40);
  expect(calls).toEqual(["actor:hc://term/1:40"]);
  expect(tail.status).toBe("ready");
  expect(tail.text).toContain("line-45");
  expect(tail.text).toContain("[redacted]");
  expect(tail.text).not.toContain("supersecret123");
  expect(tail.text).not.toContain("abcdefgh12345");
  expect(tail.text).not.toContain("sk-abcdefghijklmnop");
  expect(tail.text).not.toContain("\u001b");

  const plainLines = Array.from({ length: 50 }, (_, i) => `line-${i + 1}`).join("\n");
  expect(sanitizeTerminalTailText(plainLines, 40).split("\n")).toHaveLength(40);
  expect(sanitizeTerminalTailText(plainLines, 40).split("\n")[0]).toBe("line-11");

  const failingActorTail = {
    readActorTail: async () => ({ ok: false as const, code: "IO_FAILED" as const }),
  } as unknown as SingleProcessHub;
  expect(await readExternalTerminalTail(failingActorTail, "t1")).toEqual({ status: "error", text: "" });

  const throwingActorTail = {
    readActorTail: async () => { throw new Error("boom token=leak12345678"); },
  } as unknown as SingleProcessHub;
  expect(await readExternalTerminalTail(throwingActorTail, "t1")).toEqual({ status: "error", text: "" });

  const emptyTail = {
    readActorTail: async () => ({ ok: true as const, value: { address: "t1", text: "   \n\n" } }),
  } as unknown as SingleProcessHub;
  expect(await readExternalTerminalTail(emptyTail, "t1")).toEqual({ status: "empty", text: "" });

  const hcTailHub = {
    factoryExec: {
      readHcTerminalTail: async (input: { readonly address: string }) => ({
        ok: true as const, value: { address: input.address, text: "password=verylongsecret99\nready" },
      }),
    },
  } as unknown as SingleProcessHub;
  expect(await readExternalTerminalTail(hcTailHub, "t-hc")).toEqual({
    status: "ready", text: "password=[redacted]\nready",
  });

  const workerOnlyHub = {
    readWorker: async (input: { readonly address: string }) => ({
      ok: true as const, value: { address: input.address, text: "worker-tail-line" },
    }),
  } as unknown as SingleProcessHub;
  expect(await readExternalTerminalTail(workerOnlyHub, "t-w")).toEqual({
    status: "ready", text: "worker-tail-line",
  });

  expect(await readExternalTerminalTail({} as unknown as SingleProcessHub, "t-none")).toEqual({
    status: "unavailable", text: "",
  });
  expect(await readExternalTerminalTail(null, "t-none")).toEqual({ status: "unavailable", text: "" });
  expect(sanitizeTerminalTailText("x".repeat(500), 10)).toHaveLength(400);
});

test("external hc drawer loads and displays real terminal tail lines with refresh action", async () => {
  const app = await openWide();
  await app.press("id:harness-prefix-external");
  const externalId = "external:local:term-mid/wk-1";
  await app.waitUntil(() => app.shows(`id:scene-actor-select-${externalId}`), { timeout: 10000 });
  await app.press(`id:scene-actor-select-${externalId}`);
  await app.waitUntil(() => app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  await app.waitUntil(
    () => app.texts("id:external-terminal-tail-text").join("").includes("正在核对原子写入逻辑"),
    { timeout: 10000 },
  );
  expect(app.texts("id:external-terminal-tail-text").join("")).toContain("幂等重放检查通过");
  expect(app.shows("id:external-terminal-tail-refresh")).toBe(true);
  await app.press("id:external-terminal-tail-refresh");
  await app.waitUntil(
    () => app.texts("id:external-terminal-tail-text").join("").includes("幂等重放检查通过"),
    { timeout: 10000 },
  );
  expectCleanCopy(app.texts());
});

test("PR deep link direct URL selection only allows http/https URLs", () => {
  expect(selectPrDirectUrl("#42", "http://127.0.0.1:4173/preview")).toBe("http://127.0.0.1:4173/preview");
  expect(selectPrDirectUrl("https://github.com/o/r/pull/42", "http://127.0.0.1:4173/preview")).toBe("https://github.com/o/r/pull/42");
  expect(selectPrDirectUrl("https://github.com/o/r/pull/42")).toBe("https://github.com/o/r/pull/42");
  expect(selectPrDirectUrl("#42")).toBeNull();
  expect(selectPrDirectUrl("javascript:alert(1)")).toBeNull();
});

test("L2 failed confirmation then re-select clears stale feedback and uses single hub acknowledgeDecision path", async () => {
  const cardId = "d-reselect-1";
  const baseCard: L2DecisionCardItem = {
    id: cardId,
    factoryId: "factory-1",
    nodeId: "actor-ops",
    shortLabel: "等你拍板",
    tone: "attention",
    badge: "L2 待拍板 · Orche 请示",
    title: "是否发布",
    action: "确认发布窗口",
    target: "@ops-lead",
    scope: "来源 outbox",
    risk: "未确认不生效",
    reversible: "可改选",
    options: [{ id: "approve", label: "同意发布", detail: "" }, { id: "hold", label: "暂缓发布", detail: "" }],
    selectedOptionId: "approve",
    resolvedOptionId: null,
    resolvedAt: null,
    source: "outbox",
    targetAlias: "ops-lead",
    targetActorId: "actor-ops",
    bundle: "bundle-reselect-1",
  };
  const recordOptionIds: string[] = [];
  const ackOptionIds: string[] = [];
  const recordDecision = async (request: { readonly optionId: string }) => {
    recordOptionIds.push(request.optionId);
    return { ok: true, connected: true, persisted: true, message: "" };
  };
  const hub = {
    acknowledgeAlarm: () => false,
    acknowledgeDecision: async (input: { readonly optionId: string }) => {
      ackOptionIds.push(input.optionId);
      return ackOptionIds.length === 1
        ? { ok: false, acknowledged: false, deliveredToOrche: false, deliveryCode: "IO_FAILED", message: "发送失败" }
        : { ok: true, acknowledged: true, deliveredToOrche: true, message: "已送达" };
    },
  };

  const failedAttempt = await runL2ConfirmationAttempt({
    card: baseCard,
    selection: "approve",
    recordDecision,
    hub,
  });
  expect(failedAttempt).not.toBeNull();
  // Single authoritative path: recordDecision must NOT run when hub.acknowledgeDecision exists.
  expect(recordOptionIds).toEqual([]);
  expect(ackOptionIds).toEqual(["approve"]);
  expect(failedAttempt!.deliveryFeedback).toMatchObject({ state: "failed", optionId: "approve" });

  // Owner picks a different option: stale failure feedback is dropped from state.
  const reselected = selectL2OptionState(
    { [cardId]: "approve" },
    { [cardId]: failedAttempt!.deliveryFeedback! },
    cardId,
    "hold",
  );
  expect(reselected.selections[cardId]).toBe("hold");
  expect(reselected.delivery[cardId]).toBeUndefined();

  const retryAttempt = await runL2ConfirmationAttempt({
    card: { ...baseCard, selectedOptionId: "hold" },
    selection: reselected.selections[cardId],
    recordDecision,
    hub,
  });
  expect(retryAttempt).not.toBeNull();
  expect(recordOptionIds).toEqual([]);
  expect(ackOptionIds).toEqual(["approve", "hold"]);
  expect(retryAttempt!.chosen).toBe("hold");
  expect(retryAttempt!.outcome.acknowledged).toBe(true);
  expect(retryAttempt!.synced).toBe(true);
  expect(retryAttempt!.deliveryFeedback).toMatchObject({ state: "delivered", optionId: "hold" });

  // Precedence guard: explicit current selection beats an attached stale deliveryFeedback optionId.
  const staleFeedbackCard: L2DecisionCardItem = {
    ...baseCard,
    selectedOptionId: "hold",
    deliveryFeedback: { state: "failed", text: "发送失败可重试", retryable: true, optionId: "approve" },
  };
  const precedenceAttempt = await runL2ConfirmationAttempt({
    card: staleFeedbackCard,
    selection: "hold",
    recordDecision,
    hub,
  });
  expect(precedenceAttempt!.chosen).toBe("hold");
  expect(recordOptionIds).toEqual([]);
  expect(ackOptionIds).toEqual(["approve", "hold", "hold"]);

  // Legacy compatibility fallback: when hub.acknowledgeDecision is absent, recordDecision runs once.
  const legacyAlarmIds: string[] = [];
  const legacyAttempt = await runL2ConfirmationAttempt({
    card: baseCard,
    selection: "approve",
    recordDecision,
    hub: {
      acknowledgeAlarm: (alarmId: string) => {
        legacyAlarmIds.push(alarmId);
        return true;
      },
    },
  });
  expect(legacyAttempt!.outcome.acknowledged).toBe(true);
  expect(legacyAttempt!.synced).toBe(true);
  expect(recordOptionIds).toEqual(["approve"]);
  expect(legacyAlarmIds).toEqual([cardId]);
});

test("in-flight L2 confirmations merge only their card feedback into the latest delivery map", async () => {
  const makeCard = (id: string): L2DecisionCardItem => ({
    id,
    factoryId: "factory-1",
    nodeId: `node-${id}`,
    shortLabel: "等你拍板",
    tone: "attention",
    badge: "L2 待拍板",
    title: `决定 ${id}`,
    action: "确认",
    target: "@ops-lead",
    scope: "来源 outbox",
    risk: "未确认不生效",
    reversible: "可改选",
    options: [{ id: "approve", label: "同意", detail: "" }, { id: "hold", label: "暂缓", detail: "" }],
    selectedOptionId: "approve",
    resolvedOptionId: null,
    resolvedAt: null,
    source: "outbox",
  });
  type AckResult = { ok: boolean; acknowledged: boolean; deliveredToOrche: boolean; message: string };
  interface Deferred<T> { promise: Promise<T>; resolve: (value: T) => void }
  // App lib target is ES2023, so Promise.withResolvers is unavailable.
  const deferred = <T,>(): Deferred<T> => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => { resolve = res; });
    return { promise, resolve };
  };
  const acks = new Map<string, Deferred<AckResult>>();
  const ackStarted = new Map<string, Deferred<void>>();
  const armAck = (id: string) => {
    acks.set(id, deferred<AckResult>());
    ackStarted.set(id, deferred<void>());
  };
  armAck("A");
  const hub = {
    acknowledgeAlarm: () => false,
    acknowledgeDecision: (input: { readonly decisionId: string }) => {
      ackStarted.get(input.decisionId)!.resolve(undefined);
      return acks.get(input.decisionId)!.promise;
    },
  };
  const recordDecision = async () => ({ ok: true, connected: true, persisted: true, message: "" });
  const staleB = { state: "failed" as const, text: "B 旧失败", retryable: true, optionId: "approve" };
  let selections: Record<string, string | null> = {};
  let delivery: Record<string, L2DeliveryFeedback> = { B: staleB };

  // Card A in flight while the owner re-selects card B, clearing B's stale feedback.
  const attemptA = runL2ConfirmationAttempt({
    card: makeCard("A"),
    selection: "approve",
    recordDecision,
    hub,
  });
  await ackStarted.get("A")!.promise;
  const reselected = selectL2OptionState(selections, delivery, "B", "hold");
  selections = reselected.selections;
  delivery = reselected.delivery;
  expect(delivery.B).toBeUndefined();
  acks.get("A")!.resolve({ ok: true, acknowledged: true, deliveredToOrche: true, message: "A 已送达" });
  const resultA = await attemptA;
  expect(resultA).not.toBeNull();
  delivery = mergeL2DeliveryFeedback(delivery, "A", resultA!.deliveryFeedback);
  expect(delivery.B).toBeUndefined();
  expect(delivery.A).toMatchObject({ state: "delivered", optionId: "approve" });
  expect(selections.B).toBe("hold");

  // Two confirmations in flight resolve out of order without clobbering each other.
  delivery = { B: staleB };
  armAck("A");
  armAck("C");
  const attemptA2 = runL2ConfirmationAttempt({ card: makeCard("A"), selection: "approve", recordDecision, hub });
  const attemptC = runL2ConfirmationAttempt({ card: makeCard("C"), selection: "hold", recordDecision, hub });
  await Promise.all([ackStarted.get("A")!.promise, ackStarted.get("C")!.promise]);
  acks.get("C")!.resolve({ ok: true, acknowledged: true, deliveredToOrche: true, message: "C 已送达" });
  const resultC = await attemptC;
  delivery = mergeL2DeliveryFeedback(delivery, "C", resultC!.deliveryFeedback);
  acks.get("A")!.resolve({ ok: false, acknowledged: false, deliveredToOrche: false, message: "A 发送失败" });
  const resultA2 = await attemptA2;
  delivery = mergeL2DeliveryFeedback(delivery, "A", resultA2!.deliveryFeedback);
  expect(delivery.A).toMatchObject({ state: "failed", optionId: "approve" });
  expect(delivery.C).toMatchObject({ state: "delivered", optionId: "hold" });
  expect(delivery.B).toEqual(staleB);
});

test("runL2ConfirmationAttempt stops before outbound writes and acks once attempt is stale", async () => {
  const card: L2DecisionCardItem = {
    id: "d-stale-guard",
    factoryId: "factory-1",
    nodeId: "actor-ops",
    shortLabel: "等你拍板",
    tone: "attention",
    badge: "L2 待拍板",
    title: "是否发布",
    action: "确认发布窗口",
    target: "@ops-lead",
    scope: "来源 outbox",
    risk: "未确认不生效",
    reversible: "可改选",
    options: [{ id: "approve", label: "同意", detail: "" }, { id: "hold", label: "暂缓", detail: "" }],
    selectedOptionId: "approve",
    resolvedOptionId: null,
    resolvedAt: null,
    source: "outbox",
    bundle: "bundle-stale-guard",
  };
  const recordOptionIds: string[] = [];
  const ackOptionIds: string[] = [];
  const legacyAlarmIds: string[] = [];
  let releaseRecord: () => void = () => {};
  const recordGate = new Promise<void>((resolve) => { releaseRecord = resolve; });
  let recordStarted = false;
  const hub = {
    acknowledgeAlarm: () => false,
    acknowledgeDecision: async (input: { readonly optionId: string }) => {
      ackOptionIds.push(input.optionId);
      return { ok: true, acknowledged: true, deliveredToOrche: true, message: "sent" };
    },
  };
  const legacyHub = {
    acknowledgeAlarm: (alarmId: string) => {
      legacyAlarmIds.push(alarmId);
      return true;
    },
  };

  // Already stale before start: neither recordDecision nor acknowledgeDecision is issued.
  const preStale = await runL2ConfirmationAttempt({
    card,
    selection: "approve",
    recordDecision: async (request) => {
      recordOptionIds.push(request.optionId);
      return { ok: true, connected: true, persisted: true, message: "" };
    },
    hub,
    isStale: () => true,
  });
  expect(preStale).toBeNull();
  expect(recordOptionIds).toEqual([]);
  expect(ackOptionIds).toEqual([]);

  // Re-selection during a non-persisting legacy recordDecision still cancels before acknowledgeAlarm.
  let stale = false;
  const inFlight = runL2ConfirmationAttempt({
    card,
    selection: "approve",
    recordDecision: async (request) => {
      recordOptionIds.push(request.optionId);
      recordStarted = true;
      await recordGate;
      return { ok: true, connected: true, persisted: false, message: "" };
    },
    hub: legacyHub,
    isStale: () => stale,
  });
  while (!recordStarted) await Promise.resolve();
  stale = true;
  releaseRecord();
  expect(await inFlight).toBeNull();
  expect(recordOptionIds).toEqual(["approve"]);
  expect(legacyAlarmIds).toEqual([]);
});

test("runL2ConfirmationAttempt acks the persisted option when stale flips after legacy recordDecision persisted", async () => {
  const card: L2DecisionCardItem = {
    id: "d-stale-persist",
    factoryId: "factory-1",
    nodeId: "actor-ops",
    shortLabel: "等你拍板",
    tone: "attention",
    badge: "L2 待拍板",
    title: "是否发布",
    action: "确认发布窗口",
    target: "@ops-lead",
    scope: "来源 outbox",
    risk: "未确认不生效",
    reversible: "可改选",
    options: [{ id: "approve", label: "同意", detail: "" }, { id: "hold", label: "暂缓", detail: "" }],
    selectedOptionId: "approve",
    resolvedOptionId: null,
    resolvedAt: null,
    source: "outbox",
    bundle: "bundle-stale-persist",
  };
  const recordOptionIds: string[] = [];
  const legacyAlarmIds: string[] = [];
  let releaseRecord: () => void = () => {};
  const recordGate = new Promise<void>((resolve) => { releaseRecord = resolve; });
  let recordStarted = false;
  let stale = false;
  const legacyHub = {
    acknowledgeAlarm: (alarmId: string) => {
      legacyAlarmIds.push(alarmId);
      return true;
    },
  };

  const inFlight = runL2ConfirmationAttempt({
    card,
    selection: "approve",
    recordDecision: async (request) => {
      recordOptionIds.push(request.optionId);
      recordStarted = true;
      await recordGate;
      return { ok: true, connected: true, persisted: true, message: "已同步回写至 MStar View 决策记录。" };
    },
    hub: legacyHub,
    isStale: () => stale,
  });
  while (!recordStarted) await Promise.resolve();
  stale = true;
  releaseRecord();
  const reconciled = await inFlight;

  // MStar View already holds approve: legacy ack must converge on approve, never return null.
  expect(reconciled).not.toBeNull();
  expect(reconciled!.persistedStale).toBe(true);
  expect(reconciled!.chosen).toBe("approve");
  expect(reconciled!.synced).toBe(true);
  expect(reconciled!.syncNote).toContain("MStar View");
  expect(reconciled!.outcome.acknowledged).toBe(true);
  expect(recordOptionIds).toEqual(["approve"]);
  expect(legacyAlarmIds).toEqual(["d-stale-persist"]);
});

test("executeL2Confirmation calls acknowledgeDecision for scene decisions and maps honest three states", async () => {
  const calls: unknown[] = [];
  let ackAlarmCalls = 0;
  const baseInput = {
    decisionId: "d-outbox-1",
    optionId: "approve",
    source: "outbox" as const,
    targetAlias: "@ops-lead",
    targetActorId: "actor-ops",
    alarmOnly: false,
  };

  const deliveredHub = {
    acknowledgeAlarm: () => { ackAlarmCalls += 1; return true; },
    acknowledgeDecision: async (input: unknown) => {
      calls.push(input);
      return { ok: true, acknowledged: true, deliveredToOrche: true, message: "sent" };
    },
  };
  const delivered = await executeL2Confirmation(deliveredHub, baseInput);
  expect(delivered.acknowledged).toBe(true);
  expect(delivered.feedback).toMatchObject({ state: "delivered", text: "已送达 @ops-lead", retryable: false });
  expect(calls).toEqual([{ decisionId: "d-outbox-1", optionId: "approve", source: "outbox", targetActorId: "actor-ops" }]);
  expect(ackAlarmCalls).toBe(0);

  const deferredHub = {
    acknowledgeAlarm: () => true,
    acknowledgeDecision: async () => ({
      ok: true, acknowledged: true, deliveredToOrche: false, deliveryCode: "UNADOPTED_EXTERNAL", message: "readonly",
    }),
  };
  const deferred = await executeL2Confirmation(deferredHub, baseInput);
  expect(deferred.acknowledged).toBe(true);
  expect(deferred.feedback).toMatchObject({
    state: "deferred",
    text: "已落账（对方接管中或未认领，暂缓发送）",
    retryable: true,
  });

  const viewFailedDelivered = await executeL2Confirmation({
    acknowledgeAlarm: () => true,
    acknowledgeDecision: async () => ({
      ok: false, acknowledged: true, deliveredToOrche: true,
      deliveryCode: "MSTAR_VIEW_DECIDE_FAILED", message: "view write failed",
    }),
  }, baseInput);
  expect(viewFailedDelivered.acknowledged).toBe(true);
  expect(viewFailedDelivered.feedback).toMatchObject({
    state: "delivered", text: "已送达 @ops-lead", retryable: false,
  });
  expect(viewFailedDelivered.feedback?.warning).toContain("回写未成功");

  const failedByReceipt = await executeL2Confirmation({
    acknowledgeAlarm: () => true,
    acknowledgeDecision: async () => ({ ok: false, acknowledged: false, deliveredToOrche: false, message: "boom" }),
  }, baseInput);
  expect(failedByReceipt.acknowledged).toBe(false);
  expect(failedByReceipt.feedback?.text).toBe("发送失败可重试");

  const failedByThrow = await executeL2Confirmation({
    acknowledgeAlarm: () => true,
    acknowledgeDecision: async () => { throw new Error("ipc failed"); },
  }, baseInput);
  expect(failedByThrow.acknowledged).toBe(false);
  expect(failedByThrow.feedback).toMatchObject({ state: "failed", retryable: true });
});

test("executeL2Confirmation uses acknowledgeAlarm for alarm-only cards and honest fallback when extension missing", async () => {
  const log: string[] = [];
  const bothHub = {
    acknowledgeAlarm: (id: string) => { log.push(`alarm:${id}`); return true; },
    acknowledgeDecision: async () => {
      log.push("decision");
      return { ok: true, acknowledged: true, deliveredToOrche: true, message: "sent" };
    },
  };
  const alarmOutcome = await executeL2Confirmation(bothHub, {
    decisionId: "alarm-7", optionId: "acknowledge", source: "alarm", alarmOnly: true,
  });
  expect(alarmOutcome).toEqual({ acknowledged: true, feedback: null });
  expect(log).toEqual(["alarm:alarm-7"]);

  const alarmFail = await executeL2Confirmation({ acknowledgeAlarm: () => false }, {
    decisionId: "alarm-8", optionId: "acknowledge", alarmOnly: true,
  });
  expect(alarmFail.acknowledged).toBe(false);
  expect(alarmFail.feedback?.text).toBe("发送失败可重试");

  const missingExtFallback = await executeL2Confirmation({ acknowledgeAlarm: () => false }, {
    decisionId: "d-outbox-missing", optionId: "approve", source: "outbox", alarmOnly: false,
  });
  expect(missingExtFallback.acknowledged).toBe(false);
  expect(missingExtFallback.feedback?.text).toBe("发送失败可重试");
});

test("scene snapshot decisions enter the unified L2 list with strict badge parity, zero preselection and retry on failure", async () => {
  const app = await openWide();
  await app.press("id:harness-scene-decision-hub");
  await app.waitUntil(() => app.shows("id:rail-badge-canvas"), { timeout: 10000 });
  await showInAssistantStream(app, "l2-card-dec-snapshot-1");

  expect(app.texts("id:rail-badge-canvas").join("")).toBe("1");
  expect(app.shows("id:statusbar-counts")).toBe(false);
  expect(app.texts("id:l2-pending-count").join("")).toContain("1 项待拍板");
  expect(app.texts("id:l2-card-dec-snapshot-1").join("\n")).toContain("快照拍板事项");
  expect(app.enabled("id:l2-confirm-dec-snapshot-1")).toBe(false);
  expect(app.accessibility("id:l2-option-dec-snapshot-1-approve")?.checked).toBe("false");
  expect(app.shows("id:l2-record-dec-snapshot-1")).toBe(false);

  await app.press("id:l2-option-dec-snapshot-1-approve");
  await app.waitUntil(() => app.enabled("id:l2-confirm-dec-snapshot-1"), { timeout: 10000 });
  await showInAssistantStream(app, "l2-confirm-dec-snapshot-1");
  await app.press("id:l2-confirm-dec-snapshot-1");
  await app.waitUntil(() => app.shows("id:l2-feedback-dec-snapshot-1"), { timeout: 10000 });

  expect(app.texts("id:l2-feedback-text-dec-snapshot-1").join("")).toBe("发送失败可重试");
  expect(app.shows("id:l2-record-dec-snapshot-1")).toBe(false);
  expect(app.texts("id:rail-badge-canvas").join("")).toBe("1");
  expect(app.shows("id:statusbar-counts")).toBe(false);
  expect(app.texts("id:l2-pending-count").join("")).toContain("1 项待拍板");

  await showInAssistantStream(app, "l2-retry-dec-snapshot-1");
  await app.press("id:l2-retry-dec-snapshot-1");
  await app.waitUntil(
    () => app.texts("id:l2-feedback-text-dec-snapshot-1").join("").includes("发送失败可重试"),
    { timeout: 10000 },
  );
  expect(app.accessibility("id:l2-option-dec-snapshot-1-approve")?.checked).toBe("true");
  expect(app.shows("id:l2-record-dec-snapshot-1")).toBe(false);
  expect(app.texts("id:rail-badge-canvas").join("")).toBe("1");
  expect(app.shows("id:statusbar-counts")).toBe(false);
  expect(app.texts("id:l2-pending-count").join("")).toContain("1 项待拍板");
});

test("mixed alarm and outbox decisions share one pending count and drop only on confirmed acknowledgement", async () => {
  const app = await open(ENTRY, {
    platform: "macos",
    width: 1600,
    height: 1000,
    storage: { "mstar.p2.fullConsoleCapture": "1" },
  });
  await app.waitUntil(() => app.shows("id:workbench-topbar") && app.shows("id:rail-badge-canvas"), { timeout: 15000 });
  await showInAssistantStream(app, "l2-card-d-full-1");
  await showInAssistantStream(app, "l2-card-alarm-1");

  expect(app.texts("id:rail-badge-canvas").join("")).toBe("2");
  expect(app.shows("id:statusbar-counts")).toBe(false);
  expect(app.texts("id:l2-pending-count").join("")).toContain("2 项待拍板");
  expect(app.enabled("id:l2-confirm-d-full-1")).toBe(false);
  expect(app.enabled("id:l2-confirm-alarm-1")).toBe(false);

  await showInAssistantStream(app, "l2-option-d-full-1-warm");
  await app.press("id:l2-option-d-full-1-warm");
  await app.waitUntil(() => app.enabled("id:l2-confirm-d-full-1"), { timeout: 10000 });
  await showInAssistantStream(app, "l2-confirm-d-full-1");
  await app.press("id:l2-confirm-d-full-1");
  await app.waitUntil(() => app.shows("id:l2-feedback-d-full-1"), { timeout: 10000 });
  expect(app.texts("id:l2-feedback-text-d-full-1").join("")).toBe("发送失败可重试");
  expect(app.texts("id:rail-badge-canvas").join("")).toBe("2");

  await showInAssistantStream(app, "l2-option-alarm-1-acknowledge");
  await app.press("id:l2-option-alarm-1-acknowledge");
  await app.waitUntil(() => app.enabled("id:l2-confirm-alarm-1"), { timeout: 10000 });
  await showInAssistantStream(app, "l2-confirm-alarm-1");
  await app.press("id:l2-confirm-alarm-1");
  await app.waitUntil(() => app.shows("id:l2-record-alarm-1"), { timeout: 10000 });

  expect(app.texts("id:rail-badge-canvas").join("")).toBe("1");
  expect(app.shows("id:statusbar-counts")).toBe(false);
  expect(app.texts("id:l2-pending-count").join("")).toContain("1 项待拍板");
  expect(app.shows("id:l2-record-d-full-1")).toBe(false);
  expect(app.shows("id:l2-retry-d-full-1")).toBe(true);
});

test("unbinding a project-bound terminal sends explicit factoryId clear and detaches snapshot binding", async () => {
  const app = await openWide();
  await app.press("id:harness-collab-alias");
  await app.waitUntil(() => app.shows("id:scene-actor-select-c-harness"), { timeout: 15000 });
  await app.press("id:scene-actor-select-c-harness");
  await app.waitUntil(() => app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  await openTechDetails(app);
  await app.waitUntil(
    () => app.shows("id:identity-factory-c-f1") && app.shows("id:identity-save"),
    { timeout: 10000 },
  );
  expect(app.accessibility("id:identity-factory-c-f1")).toMatchObject({ selected: true });

  await app.press("id:identity-factory-none");
  await app.press("id:identity-save");
  await app.waitUntil(
    () => app.texts("id:probe-collab-log").join(" ").includes('identity:c-harness:')
      && app.texts("id:probe-collab-log").join(" ").includes('factoryId=""'),
    { timeout: 10000 },
  );
  await app.waitUntil(() => !app.shows("id:identity-factory-c-f1"), { timeout: 10000 });
  await openTechDetails(app);
  expect(app.accessibility("id:identity-factory-none")).toMatchObject({ selected: true });
  expect(app.texts("id:probe-collab-log").join(" ")).toContain('factoryId=""');
  expect(app.texts("id:probe-collab-log").join(" ")).not.toContain("factoryId=omit");

  // Adopting with 不归属 also forwards explicit clear factoryId="" to adoptExternalActor.
  await app.press("id:adopt-external-btn");
  await app.waitUntil(
    () => app.texts("id:probe-collab-log").join(" ").includes('adopt:harness:factoryId=""'),
    { timeout: 10000 },
  );
  expectCleanCopy(app.texts());
});

test("+ 新开工头 confirms owner-chosen directory and edited task through launchFactoryOrche", async () => {
  const app = await openWide();
  await app.press("id:harness-multi-repo-launch");
  await app.waitUntil(() => app.shows("id:rail-item-repos"), { timeout: 15000 });
  await app.press("id:rail-item-repos");
  await app.waitUntil(() => app.shows("id:repo-row-repo_beta"), { timeout: 10000 });
  expect(app.texts("id:repo-project-counts-factory-1").join("")).toContain("2 个关联目录");

  await app.press("id:repo-launch-orche-factory-1");
  await app.waitUntil(() => app.shows("id:repo-launch-draft-factory-1"), { timeout: 10000 });
  expect(app.texts("id:probe-collab-log").join(" ")).not.toContain("launch:");

  await app.press("id:repo-launch-dir-factory-1-repo_beta");
  expect(app.accessibility("id:repo-launch-dir-factory-1-repo_beta")).toMatchObject({ selected: true });
  await app.clear("id:repo-launch-task-factory-1");
  await app.paste("id:repo-launch-task-factory-1", { text: "推进双目录联调" });
  await app.press("id:repo-launch-confirm-factory-1");

  await app.waitUntil(
    () => app.texts("id:probe-collab-log").join(" ").includes("launch:factory-1:repo_beta:推进双目录联调"),
    { timeout: 10000 },
  );
  expect(app.texts("id:repo-project-notice").join("")).toContain("已发起新开工头请求");
  expect(app.texts("id:probe-collab-log").join(" ")).not.toContain("推进当前项目任务");
});

test("ForemanConsole → HubAssistantPanel L2 deferred → failed retry → delivered transitions and exact-bundle view confirm", async () => {
  const app = await openWide();
  await app.press("id:harness-l2-ack-retry");
  await app.waitUntil(() => app.shows("id:rail-badge-canvas"), { timeout: 15000 });
  await showInAssistantStream(app, "l2-card-dec-l2-loop");

  expect(app.texts("id:rail-badge-canvas").join("")).toBe("1");
  expect(app.texts("id:l2-pending-count").join("")).toContain("1 项待拍板");
  expect(app.enabled("id:l2-confirm-dec-l2-loop")).toBe(false);

  await showInAssistantStream(app, "l2-option-dec-l2-loop-approve");
  await app.press("id:l2-option-dec-l2-loop-approve");
  await app.waitUntil(() => app.enabled("id:l2-confirm-dec-l2-loop"), { timeout: 10000 });
  await showInAssistantStream(app, "l2-confirm-dec-l2-loop");
  await app.press("id:l2-confirm-dec-l2-loop");
  await app.waitUntil(
    () => app.texts("id:l2-feedback-text-dec-l2-loop").join("") === "已落账（对方接管中或未认领，暂缓发送）",
    { timeout: 10000 },
  );

  // Deferred acknowledgement persists exact-bundle MStar View decision once and shows retry.
  expect(app.texts("id:probe-collab-log").join(" ")).toContain("view-decide:bundle-exact-1:true:owner_click");
  expect(app.texts("id:probe-collab-log").join(" ")).toContain("ack:dec-l2-loop:approve:outbox:actor-ops#1");
  expect(app.shows("id:l2-record-dec-l2-loop")).toBe(true);
  expect(app.shows("id:l2-retry-dec-l2-loop")).toBe(true);
  expect(app.shows("id:statusbar-counts")).toBe(false);
  expect(app.shows("id:l2-pending-count")).toBe(false);

  // Retry #1 fails acknowledgement: card must keep retry action and re-enter pending counts.
  await showInAssistantStream(app, "l2-retry-dec-l2-loop");
  await app.press("id:l2-retry-dec-l2-loop");
  await app.waitUntil(
    () => app.texts("id:l2-feedback-text-dec-l2-loop").join("") === "发送失败可重试",
    { timeout: 10000 },
  );
  expect(app.shows("id:l2-retry-dec-l2-loop")).toBe(true);
  expect(app.shows("id:statusbar-counts")).toBe(false);
  expect(app.texts("id:l2-pending-count").join("")).toContain("1 项待拍板");
  expect(app.accessibility("id:l2-option-dec-l2-loop-approve")?.checked).toBe("true");

  // Retry #2 delivers to orche: banner reports 已送达 @ops-lead and retry affordance clears.
  await showInAssistantStream(app, "l2-retry-dec-l2-loop");
  await app.press("id:l2-retry-dec-l2-loop");
  await app.waitUntil(
    () => app.texts("id:l2-feedback-text-dec-l2-loop").join("") === "已送达 @ops-lead",
    { timeout: 10000 },
  );
  expect(app.shows("id:l2-retry-dec-l2-loop")).toBe(false);
  expect(app.shows("id:statusbar-counts")).toBe(false);
  expect(app.shows("id:l2-pending-count")).toBe(false);
  expect(app.shows("id:rail-badge-canvas")).toBe(false);
  expect(app.texts("id:hub-composer-status").join("")).toBe("已送达 @ops-lead");

  // Request payload preserved across all three attempts; hub writes exact bundle once (no double call).
  const log = app.texts("id:probe-collab-log").join(" ");
  expect(log).toContain("ack:dec-l2-loop:approve:outbox:actor-ops#3");
  const viewWrites = log.split(" ").filter((entry) => entry.startsWith("view-decide:"));
  expect(viewWrites).toEqual(["view-decide:bundle-exact-1:true:owner_click"]);
  expectCleanCopy(app.texts());
});

test("QC2-W-003 same-card in-flight re-selection keeps failed attempt pending and reconciles late ack from snapshot", async () => {
  const app = await openWide();
  await app.press("id:harness-l2-same-card");
  await app.waitUntil(() => app.shows("id:rail-badge-canvas"), { timeout: 15000 });
  await showInAssistantStream(app, "l2-card-dec-l2-loop");

  const ackLogHas = (tag: string) => app.texts("id:probe-collab-log").join(" ").includes(tag);
  const expectHoldStillPending = async () => {
    await app.waitUntil(
      () => app.accessibility("id:l2-option-dec-l2-loop-hold")?.checked === "true",
      { timeout: 10000 },
    );
    expect(app.accessibility("id:l2-option-dec-l2-loop-approve")?.checked).toBe("false");
    expect(app.shows("id:l2-record-dec-l2-loop")).toBe(false);
    expect(app.shows("id:l2-feedback-dec-l2-loop")).toBe(false);
    expect(app.shows("id:l2-retry-dec-l2-loop")).toBe(false);
    expect(app.texts("id:l2-pending-count").join("")).toContain("1 项待拍板");
    expect(app.shows("id:statusbar-counts")).toBe(false);
  };

  // Failure path: approve confirm in flight, owner re-selects hold, approve ack fails late.
  await showInAssistantStream(app, "l2-option-dec-l2-loop-approve");
  await app.press("id:l2-option-dec-l2-loop-approve");
  await app.waitUntil(() => app.enabled("id:l2-confirm-dec-l2-loop"), { timeout: 10000 });
  await showInAssistantStream(app, "l2-confirm-dec-l2-loop");
  await app.press("id:l2-confirm-dec-l2-loop");
  await app.waitUntil(() => ackLogHas("ack:dec-l2-loop:approve:outbox:actor-ops#1"), { timeout: 10000 });

  await showInAssistantStream(app, "l2-option-dec-l2-loop-hold");
  await app.press("id:l2-option-dec-l2-loop-hold");
  await app.waitUntil(
    () => app.accessibility("id:l2-option-dec-l2-loop-hold")?.checked === "true",
    { timeout: 10000 },
  );

  await app.press("id:harness-l2-ack-fail");
  await app.waitUntil(() => ackLogHas("ack-settled:approve#1"), { timeout: 10000 });
  await expectHoldStillPending();

  // Success path: approve ack already in flight settles after re-selecting hold; snapshot reconciliation wins.
  await showInAssistantStream(app, "l2-option-dec-l2-loop-approve");
  await app.press("id:l2-option-dec-l2-loop-approve");
  await app.waitUntil(
    () => app.accessibility("id:l2-option-dec-l2-loop-approve")?.checked === "true"
      && app.enabled("id:l2-confirm-dec-l2-loop"),
    { timeout: 10000 },
  );
  await showInAssistantStream(app, "l2-confirm-dec-l2-loop");
  await app.press("id:l2-confirm-dec-l2-loop");
  await app.waitUntil(() => ackLogHas("ack:dec-l2-loop:approve:outbox:actor-ops#2"), { timeout: 10000 });

  await showInAssistantStream(app, "l2-option-dec-l2-loop-hold");
  await app.press("id:l2-option-dec-l2-loop-hold");
  await app.waitUntil(
    () => app.accessibility("id:l2-option-dec-l2-loop-hold")?.checked === "true",
    { timeout: 10000 },
  );

  await app.press("id:harness-l2-ack-ok");
  await app.waitUntil(() => ackLogHas("ack-settled:approve#2"), { timeout: 10000 });
  await app.waitUntil(
    () => !app.shows("id:l2-pending-count")
      && !app.shows("id:l2-card-dec-l2-loop"),
    { timeout: 10000 },
  );
  expect(app.shows("id:l2-confirm-dec-l2-loop")).toBe(false);
  expect(app.shows("id:statusbar-counts")).toBe(false);

  // No divergent hold confirmation or extra MStar View write was issued for the re-selected option.
  const log = app.texts("id:probe-collab-log").join(" ");
  expect(log).not.toContain("ack:dec-l2-loop:hold:");
  expect(log.split(" ").filter((entry) => entry.startsWith("view-decide:"))).toHaveLength(2);
  expectCleanCopy(app.texts());
});

test("L2 re-selection during MStar View persist reconciles persisted option without divergent ack/decide", async () => {
  const app = await openWide();
  await app.press("id:harness-l2-stale-persist");
  await app.waitUntil(() => app.shows("id:rail-badge-canvas"), { timeout: 15000 });
  await showInAssistantStream(app, "l2-card-dec-l2-loop");

  await showInAssistantStream(app, "l2-option-dec-l2-loop-approve");
  await app.press("id:l2-option-dec-l2-loop-approve");
  await app.waitUntil(() => app.enabled("id:l2-confirm-dec-l2-loop"), { timeout: 10000 });
  await showInAssistantStream(app, "l2-confirm-dec-l2-loop");
  await app.press("id:l2-confirm-dec-l2-loop");
  await app.waitUntil(
    () => app.texts("id:probe-collab-log").join(" ").includes("view-option:approve"),
    { timeout: 10000 },
  );

  // Re-select hold while bridge.decide is still in flight, then let the MStar View write land.
  await showInAssistantStream(app, "l2-option-dec-l2-loop-hold");
  await app.press("id:l2-option-dec-l2-loop-hold");
  await app.waitUntil(
    () => app.accessibility("id:l2-option-dec-l2-loop-hold")?.checked === "true",
    { timeout: 10000 },
  );
  expect(app.shows("id:l2-record-dec-l2-loop")).toBe(false);

  await app.press("id:harness-l2-release-view");
  await app.waitUntil(
    () => app.texts("id:probe-collab-log").join(" ").includes("ack:dec-l2-loop:approve:outbox:actor-ops#1")
      && !app.shows("id:l2-pending-count")
      && !app.shows("id:l2-card-dec-l2-loop"),
    { timeout: 10000 },
  );
  expect(app.shows("id:statusbar-counts")).toBe(false);

  const log = app.texts("id:probe-collab-log").join(" ");
  expect(log).toContain("ack:dec-l2-loop:approve:outbox:actor-ops#1");
  expect(log).not.toContain("ack:dec-l2-loop:hold:");
  expect(log.split(" ").filter((entry) => entry.startsWith("view-option:"))).toEqual(["view-option:approve"]);
  expectCleanCopy(app.texts());
});

test("QC2-W-004 overlapping same-card confirm during View write is rejected; post-completion newest selection wins", async () => {
  const app = await openWide();
  await app.press("id:harness-l2-overlap-persist");
  await app.waitUntil(() => app.shows("id:rail-badge-canvas"), { timeout: 15000 });
  await showInAssistantStream(app, "l2-card-dec-l2-loop");

  const logText = () => app.texts("id:probe-collab-log").join(" ");
  const viewOptions = () => logText().split(" ").filter((entry) => entry.startsWith("view-option:"));
  const acks = () => logText().split(" ").filter((entry) => entry.startsWith("ack:dec-l2-loop:"));

  await showInAssistantStream(app, "l2-option-dec-l2-loop-approve");
  await app.press("id:l2-option-dec-l2-loop-approve");
  await app.waitUntil(() => app.enabled("id:l2-confirm-dec-l2-loop"), { timeout: 10000 });
  await showInAssistantStream(app, "l2-confirm-dec-l2-loop");
  await app.press("id:l2-confirm-dec-l2-loop");
  await app.waitUntil(() => viewOptions().join(",") === "view-option:approve", { timeout: 10000 });

  // Order 1: re-select hold and attempt a second confirm while first View write is still pending.
  await showInAssistantStream(app, "l2-option-dec-l2-loop-hold");
  await app.press("id:l2-option-dec-l2-loop-hold");
  await app.waitUntil(() => app.accessibility("id:l2-option-dec-l2-loop-hold")?.checked === "true", { timeout: 10000 });
  await app.press("id:l2-confirm-dec-l2-loop");

  await app.waitUntil(() => app.texts("id:hub-composer-status").join("") === "确认处理中，请稍候", { timeout: 10000 });
  expect(viewOptions()).toEqual(["view-option:approve"]);
  expect(acks()).toEqual([]);
  expect(app.accessibility("id:l2-option-dec-l2-loop-hold")?.checked).toBe("true");
  expect(app.accessibility("id:l2-option-dec-l2-loop-approve")?.checked).toBe("false");
  expect(app.shows("id:l2-record-dec-l2-loop")).toBe(false);

  // Release View write; first attempt reconciles into deferred ack, still holding the per-card lock.
  await app.press("id:harness-l2-release-view");
  await app.waitUntil(() => acks().length === 1, { timeout: 10000 });
  expect(acks()).toEqual(["ack:dec-l2-loop:approve:outbox:actor-ops#1"]);
  await app.press("id:l2-confirm-dec-l2-loop");
  await app.waitUntil(() => app.texts("id:hub-composer-status").join("") === "确认处理中，请稍候", { timeout: 10000 });
  expect(viewOptions()).toEqual(["view-option:approve"]);
  expect(acks()).toHaveLength(1);

  await app.press("id:harness-l2-ack-fail");
  await app.waitUntil(
    () => logText().includes("ack-settled:approve#1")
      && app.texts("id:l2-pending-count").join("") === "1 项待拍板"
      && app.accessibility("id:l2-option-dec-l2-loop-hold")?.checked === "true",
    { timeout: 10000 },
  );
  await app.waitUntil(
    () => app.texts("id:hub-composer-status").join("") === "改选尚未确认，请重新确认最新选项。",
    { timeout: 10000 },
  );
  expect(app.shows("id:l2-record-dec-l2-loop")).toBe(false);

  // After the first attempt completes, confirming the newest selection (hold) becomes authoritative.
  await app.waitUntil(() => app.enabled("id:l2-confirm-dec-l2-loop"), { timeout: 10000 });
  await app.press("id:l2-confirm-dec-l2-loop");
  await app.waitUntil(() => viewOptions().join(",") === "view-option:approve,view-option:hold", { timeout: 10000 });
  await app.press("id:harness-l2-release-view");
  await app.waitUntil(() => acks().length === 2, { timeout: 10000 });
  expect(acks()).toEqual([
    "ack:dec-l2-loop:approve:outbox:actor-ops#1",
    "ack:dec-l2-loop:hold:outbox:actor-ops#2",
  ]);
  await app.press("id:harness-l2-ack-ok");
  await app.waitUntil(
    () => app.texts("id:l2-record-dec-l2-loop").join("").includes("已选「暂缓发布」")
      && !app.shows("id:l2-pending-count"),
    { timeout: 10000 },
  );
  expect(viewOptions()).toEqual(["view-option:approve", "view-option:hold"]);
  expectCleanCopy(app.texts());
});

test("QC2-W-004 overlapping same-card confirm after View write completion during pending ack is rejected", async () => {
  const app = await openWide();
  await app.press("id:harness-l2-overlap-persist");
  await app.waitUntil(() => app.shows("id:rail-badge-canvas"), { timeout: 15000 });
  await showInAssistantStream(app, "l2-card-dec-l2-loop");

  const logText = () => app.texts("id:probe-collab-log").join(" ");
  const viewOptions = () => logText().split(" ").filter((entry) => entry.startsWith("view-option:"));
  const acks = () => logText().split(" ").filter((entry) => entry.startsWith("ack:dec-l2-loop:"));

  await showInAssistantStream(app, "l2-option-dec-l2-loop-approve");
  await app.press("id:l2-option-dec-l2-loop-approve");
  await app.waitUntil(() => app.enabled("id:l2-confirm-dec-l2-loop"), { timeout: 10000 });
  await showInAssistantStream(app, "l2-confirm-dec-l2-loop");
  await app.press("id:l2-confirm-dec-l2-loop");
  await app.waitUntil(() => viewOptions().join(",") === "view-option:approve", { timeout: 10000 });

  // Order 2: View write completes before ack; second confirm overlaps the pending ack instead.
  await app.press("id:harness-l2-release-view");
  await app.waitUntil(() => acks().join(",") === "ack:dec-l2-loop:approve:outbox:actor-ops#1", { timeout: 10000 });
  await app.press("id:l2-option-dec-l2-loop-hold");
  await app.waitUntil(() => app.accessibility("id:l2-option-dec-l2-loop-hold")?.checked === "true", { timeout: 10000 });
  await app.press("id:l2-confirm-dec-l2-loop");

  await app.waitUntil(() => app.texts("id:hub-composer-status").join("") === "确认处理中，请稍候", { timeout: 10000 });
  expect(viewOptions()).toEqual(["view-option:approve"]);
  expect(acks()).toEqual(["ack:dec-l2-loop:approve:outbox:actor-ops#1"]);
  expect(app.accessibility("id:l2-option-dec-l2-loop-hold")?.checked).toBe("true");
  expect(app.shows("id:l2-record-dec-l2-loop")).toBe(false);

  await app.press("id:harness-l2-ack-fail");
  await app.waitUntil(() => logText().includes("ack-settled:approve#1"), { timeout: 10000 });
  // First attempt became stale during ack: cancelled-attempt reload keeps pending card and newer hold selection.
  await app.waitUntil(
    () => app.texts("id:l2-pending-count").join("") === "1 项待拍板"
      && app.accessibility("id:l2-option-dec-l2-loop-hold")?.checked === "true",
    { timeout: 10000 },
  );
  await app.waitUntil(
    () => app.texts("id:hub-composer-status").join("") === "改选尚未确认，请重新确认最新选项。",
    { timeout: 10000 },
  );
  expect(app.texts("id:hub-composer-status").join("")).not.toContain("确认处理中，请稍候");
  expect(app.shows("id:l2-record-dec-l2-loop")).toBe(false);

  await app.press("id:l2-confirm-dec-l2-loop");
  await app.waitUntil(() => viewOptions().join(",") === "view-option:approve,view-option:hold", { timeout: 10000 });
  await app.press("id:harness-l2-release-view");
  await app.waitUntil(() => acks().length === 2, { timeout: 10000 });
  expect(acks()).toEqual([
    "ack:dec-l2-loop:approve:outbox:actor-ops#1",
    "ack:dec-l2-loop:hold:outbox:actor-ops#2",
  ]);
  await app.press("id:harness-l2-ack-ok");
  await app.waitUntil(
    () => app.texts("id:l2-record-dec-l2-loop").join("").includes("已选「暂缓发布」")
      && !app.shows("id:l2-pending-count"),
    { timeout: 10000 },
  );
  expectCleanCopy(app.texts());
});

test("QC2-W-002 delivered receipt with MStar View failure shows 已送达 and independent warning without retry-send", async () => {
  const app = await openWide();
  await app.press("id:harness-l2-view-warn");
  await app.waitUntil(() => app.shows("id:rail-badge-canvas"), { timeout: 15000 });
  await showInAssistantStream(app, "l2-option-dec-l2-loop-approve");
  await app.press("id:l2-option-dec-l2-loop-approve");
  await app.waitUntil(() => app.enabled("id:l2-confirm-dec-l2-loop"), { timeout: 10000 });
  await showInAssistantStream(app, "l2-confirm-dec-l2-loop");
  await app.press("id:l2-confirm-dec-l2-loop");
  await app.waitUntil(
    () => app.texts("id:l2-feedback-text-dec-l2-loop").join("") === "已送达 @ops-lead",
    { timeout: 10000 },
  );

  expect(app.texts("id:l2-feedback-text-dec-l2-loop").join("")).not.toContain("暂缓发送");
  expect(app.texts("id:l2-feedback-warning-dec-l2-loop").join("")).toContain("在线看板回写未成功");
  expect(app.texts("id:l2-feedback-warning-dec-l2-loop").join("")).not.toContain("MStar View");
  expect(app.shows("id:l2-retry-dec-l2-loop")).toBe(false);
  expect(app.shows("id:statusbar-counts")).toBe(false);
  expect(app.shows("id:l2-pending-count")).toBe(false);
  expect(app.shows("id:rail-badge-canvas")).toBe(false);

  // Detail mode surfaces the raw MStar View warning + receipt code.
  await app.press("id:detail-mode-toggle");
  await app.waitUntil(() => app.accessibility("id:detail-mode-toggle")?.selected === true, { timeout: 10000 });
  await showInAssistantStream(app, "l2-feedback-warning-dec-l2-loop");
  expect(app.texts("id:l2-feedback-warning-dec-l2-loop").join("")).toContain("MStar View");
  expectCleanCopy(app.texts());
});

test("chief quick chips answer from real scenario data without sending fake turns and show honest dispatch receipts", async () => {
  const app = await openWide();
  await app.waitUntil(() => app.shows("id:hub-quick-chip-0"), { timeout: 10000 });

  await app.press("id:hub-quick-chip-0");
  await app.waitUntil(
    () => app.texts().some((text) => text.includes("当前产线真实概况")),
    { timeout: 10000 },
  );
  const statusReply = app.texts().find((text) => text.includes("当前产线真实概况")) ?? "";
  expect(statusReply).toContain("待拍板：当前 0 件待拍板事项");
  expect(statusReply).toContain("未确认告警：0 条");
  expect(app.value("id:hub-composer-input")).toBe("");
  expect(app.texts("id:probe-console-send-log").join("")).toBe("0|");

  await app.press("id:harness-scene-decision-hub");
  await app.waitUntil(() => app.texts("id:l2-pending-count").join("").includes("1 项待拍板"), { timeout: 15000 });
  await app.press("id:hub-quick-chip-1");
  await app.waitUntil(
    () => app.texts().some((text) => text.includes("当前共有 1 件待拍板事项") && text.includes("快照拍板事项")),
    { timeout: 10000 },
  );
  const listReply = app.texts().find((text) => text.includes("当前共有 1 件待拍板事项")) ?? "";
  expect(listReply).toContain("同意");
  expect(findForbiddenUiCopy(`${statusReply}\n${listReply}`)).toEqual([]);
  expect(app.value("id:hub-composer-input")).toBe("");

  await app.press("id:harness-collab-alias");
  await app.waitUntil(() => app.shows("id:scene-actor-c-orche"), { timeout: 15000 });
  await sendComposer(app, "@vps-relay 请继续推进");
  await app.waitUntil(() => app.shows("id:dispatch-receipt"), { timeout: 10000 });
  expect(app.texts("id:dispatch-receipt-title").join("")).toBe("发送已拦截");
  expect(app.texts("id:dispatch-receipt-text").join("")).toContain("正在被接管，已暂缓发送");

  await app.clear("id:hub-composer-input");
  await sendComposer(app, "@factory 请同步进展");
  await app.waitUntil(
    () => app.texts("id:dispatch-receipt-title").join("").includes("已送达目标"),
    { timeout: 10000 },
  );
  expect(app.texts("id:dispatch-receipt-text").join("")).toContain("已送达 @factory");
  expectCleanCopy(app.texts("id:dispatch-receipt"));
});
