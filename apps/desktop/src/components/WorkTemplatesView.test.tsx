import { expect, open, test, type App } from "nsh/test";
import { AGENT_CATALOG } from "../agents-hub-catalog";

const ENTRY = "./WorkTemplatesView.test-entry.tsx";
const DESKTOP = { platform: "macos", width: 920, height: 760 } as const;

const ENGINE_SLUGS = ["omp-oh-my-pi", "codex", "claude-code", "dsh", "opencode", "pi"] as const;

const CANONICAL_LEAF_ROLES = [
  "architect",
  "prototyper",
  "verifier",
  "code-reviewer",
  "fullstack-dev",
  "fullstack-dev-2",
  "frontend-dev",
  "qc-specialist",
  "qc-specialist-2",
  "ops-engineer",
  "writing-specialist",
  "research",
] as const;

const FORBIDDEN_COPY = [
  "Agents Hub",
  "大脑",
  "Foreman 脑",
  "designme.dev",
  "hc --keep",
  "/skill:",
  "/morning-star-harness:",
] as const;

function expectCleanCopy(texts: readonly string[]) {
  const joined = texts.join("\n");
  for (const banned of FORBIDDEN_COPY) {
    expect(joined.toLowerCase()).not.toContain(banned.toLowerCase());
  }
  expect(joined).not.toMatch(/#[0-9a-fA-F]{6}\b/);
  expect(joined).not.toContain("--no-daemon");
}

async function ready() {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:work-templates-view"), {
    timeout: 15000,
  });
  return app;
}

async function mountDirtyTemplates(app: App) {
  await app.press("id:probe-unmount-templates");
  await app.waitUntil(() => !app.shows("id:work-templates-view"), { timeout: 10000 });
  await app.press("id:probe-mount-dirty");
  await app.waitUntil(() => app.shows("id:work-templates-view"), { timeout: 10000 });
}

async function renameAssistantWithValidation(app: App) {
  expect(app.enabled("id:settings-name-save")).toBe(false);
  await app.clear("id:settings-name-input");
  await app.paste("id:settings-name-input", { text: "   " });
  expect(app.enabled("id:settings-name-save")).toBe(true);
  await app.press("id:settings-name-save");
  await app.waitUntil(() => app.shows("id:settings-name-error"), { timeout: 10000 });
  expect(app.texts()).toContain("名字不能为空");
  expect(app.texts()).toContain("renamed:none");
  await app.clear("id:settings-name-input");
  await app.paste("id:settings-name-input", { text: "星河" });
  expect(app.enabled("id:settings-name-save")).toBe(true);
  await app.press("id:settings-name-save");
  await app.waitUntil(() => app.texts().includes("renamed:星河"), { timeout: 10000 });
  expect(app.shows("id:settings-name-saved")).toBe(true);
  expect(app.enabled("id:settings-name-save")).toBe(false);
}

/** Chips fill balanced grid rows: no lone orphan chip, equal widths per row, single-line height. */
function expectBalancedChipRows(
  app: App,
  ids: readonly string[],
  expected: { readonly rows: number; readonly maxPerRow: number; readonly maxHeight: number },
) {
  const rows: { readonly y: number; readonly widths: number[] }[] = [];
  for (const id of ids) {
    const box = app.layout(id);
    expect(box).not.toBeNull();
    const chip = box!;
    expect(chip.height).toBeLessThanOrEqual(expected.maxHeight);
    const row = rows.find((item) => Math.abs(item.y - chip.y) < 2);
    if (row === undefined) rows.push({ y: chip.y, widths: [chip.width] });
    else row.widths.push(chip.width);
  }
  expect(rows.length).toBe(expected.rows);
  for (const row of rows) {
    expect(row.widths.length).toBeGreaterThanOrEqual(2);
    expect(row.widths.length).toBeLessThanOrEqual(expected.maxPerRow);
    for (const width of row.widths) expect(Math.abs(width - row.widths[0]!)).toBeLessThan(1.5);
  }
}

test("renders 4 operable role cards, catalog engines, policy banner, routing card, and clean copy", async () => {
  const app = await ready();
  expect(app.shows("id:role-card-foreman")).toBe(true);
  expect(app.shows("id:role-card-pm")).toBe(true);
  expect(app.shows("id:role-card-mgr")).toBe(true);
  expect(app.shows("id:role-card-drt")).toBe(true);
  expect(app.shows("id:templates-auto-policy")).toBe(true);
  expect(app.shows("id:templates-routing-card")).toBe(true);

  const texts = app.texts();
  expect(texts).toContain("团队分工");
  expect(texts).not.toContain("工作安排模板");
  expect(texts).not.toContain("Foreman (orche)");
  for (const text of [
    "工头", "项目经理", "验证管家", "执行席位", "与默认推荐一致",
    "会话保持、中断恢复等底层安排由团队自动处理，无需你手动操心。",
    "小修", "标准功能", "调研与审计",
    "OMP (oh-my-pi)", "Codex", "Claude Code", "DSH", "OpenCode", "Pi",
  ]) expect(texts).toContain(text);
  const routingText = app.texts("id:templates-routing-card").join("\n");
  for (const target of ["执行席位", "项目经理 + 验证管家", "验证管家"]) {
    expect(routingText).toContain(target);
  }
  for (const legacyRole of ["总管", "开发", "核验", "专项", "研发", "管理", "专家"]) {
    expect(texts).not.toContain(legacyRole);
  }
  expect(texts.join("\n")).not.toContain("工厂");
  expect(texts.filter((text) => text === "默认按推荐方式安排，无需手动调整。").length).toBe(1);
  expect(texts.join("\n")).not.toContain("不再提供假开关");
  expect(app.enabled("id:templates-save-btn")).toBe(false);
  expect(app.shows("id:templates-undo-btn")).toBe(false);
  expect(texts.join("\n")).not.toContain("引擎");
  expect(texts.join("\n")).not.toContain("模型");
  expectCleanCopy(texts);

  const primaryCards = ["foreman", "pm", "mgr"].map((id) => app.layout(`id:role-card-${id}`));
  expect(primaryCards.every((box) => box !== null)).toBe(true);
  for (const box of primaryCards) {
    expect(Math.abs(box!.height - primaryCards[0]!.height)).toBeLessThan(2);
    expect(Math.abs(box!.y + box!.height - (primaryCards[0]!.y + primaryCards[0]!.height))).toBeLessThan(2);
  }

  await app.press("id:toggle-detail-mode");
  await app.waitUntil(() => app.texts().includes("Foreman (orche)"), { timeout: 10000 });
  expect(app.texts()).toContain("工作安排模板");
  expect(app.shows("id:advanced-roles-list")).toBe(true);
  expect(app.texts().join("\n")).toContain("引擎");
  expect(app.texts().join("\n")).toContain("模型");
  const modelNote = app.texts("id:work-templates-view").join("\n");
  expect(modelNote.split("模板不指定模型").length - 1).toBe(1);
});

test("12 canonical leaf roles use a compact 3-column grid with Chinese names, L2-only slugs, and operable controls", async () => {
  const app = await ready();

  expect(app.shows("id:advanced-roles-list")).toBe(false);
  expect(app.accessibility("id:toggle-advanced-roles")).toMatchObject({
    expanded: false,
  });
  expect(app.texts().join("\n")).toContain(
    "高级：按专业角色单独安排（12 个席位 · 当前已调整 0 项）",
  );
  expect(app.texts().join("\n")).not.toContain("引擎");
  expect(app.texts().join("\n")).not.toContain("模型");

  await app.press("id:toggle-advanced-roles");
  await app.waitUntil(() => app.shows("id:advanced-roles-list"), { timeout: 10000 });
  for (const role of CANONICAL_LEAF_ROLES) {
    expect(app.shows(`id:leaf-role-${role}`)).toBe(true);
  }
  const l1Seats = app.texts("id:advanced-roles-list").join("\n");
  expect(l1Seats).toContain("架构");
  expect(l1Seats).toContain("跟随执行席位");
  expect(l1Seats).not.toContain("不再提供假开关");
  expect(l1Seats).not.toContain("只读");
  for (const role of CANONICAL_LEAF_ROLES) expect(l1Seats).not.toContain(role);
  for (const role of CANONICAL_LEAF_ROLES) {
    expect(app.shows(`id:leaf-role-${role}-follow`)).toBe(false);
    expect(app.shows(`id:leaf-role-${role}-engine-codex`)).toBe(false);
  }

  await app.scroll("id:work-templates-view", 520);
  const firstRow = ["architect", "prototyper", "verifier"].map((role) =>
    app.layout(`id:leaf-role-${role}`),
  );
  const nextRow = app.layout("id:leaf-role-code-reviewer");
  expect(firstRow.every((box) => box !== null)).toBe(true);
  expect(nextRow).not.toBeNull();
  expect(Math.abs(firstRow[0]!.y - firstRow[1]!.y)).toBeLessThan(2);
  expect(Math.abs(firstRow[1]!.y - firstRow[2]!.y)).toBeLessThan(2);
  expect(firstRow[0]!.x).toBeLessThan(firstRow[1]!.x);
  expect(firstRow[1]!.x).toBeLessThan(firstRow[2]!.x);
  expect(nextRow!.y).toBeGreaterThan(firstRow[0]!.y);
  expect(app.layout("id:advanced-roles-list")!.height).toBeLessThan(320);

  await app.press("id:leaf-role-architect-toggle");
  await app.waitUntil(() => app.shows("id:leaf-role-architect-follow"), { timeout: 10000 });
  expect(app.shows("id:leaf-role-prototyper-follow")).toBe(false);
  await app.press("id:leaf-role-prototyper-toggle");
  await app.waitUntil(() => app.shows("id:leaf-role-prototyper-follow"), { timeout: 10000 });
  expect(app.shows("id:leaf-role-architect-follow")).toBe(false);
  await app.press("id:leaf-role-prototyper-toggle");
  await app.waitUntil(() => !app.shows("id:leaf-role-prototyper-follow"), { timeout: 10000 });
  await app.press("id:leaf-role-architect-toggle");
  await app.waitUntil(() => app.shows("id:leaf-role-architect-follow"), { timeout: 10000 });
  expectBalancedChipRows(
    app,
    ENGINE_SLUGS.map((slug) => `id:leaf-role-architect-engine-${slug}`),
    { rows: 3, maxPerRow: 2, maxHeight: 28 },
  );
  expect(app.layout("id:leaf-role-architect-follow")!.width).toBeGreaterThan(
    app.layout("id:leaf-role-architect-engine-codex")!.width,
  );

  await app.press("id:toggle-detail-mode");
  await app.waitUntil(() => app.texts().includes("Foreman (orche)"), { timeout: 10000 });
  expect(app.texts().join("\n")).toContain(
    "高级：按专业角色覆写引擎（12 个席位 · 当前已覆写 0 项）",
  );
  const l2Seats = app.texts("id:advanced-roles-list").join("\n");
  for (const role of CANONICAL_LEAF_ROLES) expect(l2Seats).toContain(role);

  await app.press("id:leaf-role-architect-engine-codex");
  await app.waitUntil(() => app.texts().includes("leaf:architect:override:Codex:"), { timeout: 10000 });
  await app.waitUntil(() => app.texts().join("\n").includes("当前已覆写 1 项"), { timeout: 10000 });
  expect(app.texts("id:advanced-roles-list").join("\n")).toContain("单独指定 Codex");

  await app.press("id:leaf-role-architect-follow");
  await app.waitUntil(() => app.texts().includes("leaf:architect:plugin::"), { timeout: 10000 });
  await app.waitUntil(() => app.texts().join("\n").includes("当前已覆写 0 项"), { timeout: 10000 });
});

test("detailMode auto-expands advanced roles and toggle collapses and re-expands them", async () => {
  const app = await ready();
  expect(app.shows("id:advanced-roles-list")).toBe(false);

  await app.press("id:toggle-detail-mode");
  await app.waitUntil(() => app.shows("id:advanced-roles-list"), { timeout: 10000 });
  expect(app.accessibility("id:toggle-advanced-roles")).toMatchObject({ expanded: true });
  expect(app.texts()).toContain("收起");

  await app.press("id:toggle-advanced-roles");
  await app.waitUntil(() => !app.shows("id:advanced-roles-list"), { timeout: 10000 });
  expect(app.accessibility("id:toggle-advanced-roles")).toMatchObject({ expanded: false });
  expect(app.texts()).toContain("展开");

  await app.press("id:toggle-advanced-roles");
  await app.waitUntil(() => app.shows("id:advanced-roles-list"), { timeout: 10000 });
  expect(app.accessibility("id:toggle-advanced-roles")).toMatchObject({ expanded: true });

  await app.press("id:toggle-detail-mode");
  expect(app.accessibility("id:toggle-advanced-roles")).toMatchObject({ expanded: true });
  expect(app.shows("id:advanced-roles-list")).toBe(true);
  await app.press("id:toggle-detail-mode");
  expect(app.accessibility("id:toggle-advanced-roles")).toMatchObject({ expanded: true });
  expect(app.shows("id:advanced-roles-list")).toBe(true);

  await app.press("id:toggle-advanced-roles");
  expect(app.accessibility("id:toggle-advanced-roles")).toMatchObject({ expanded: false });
  expect(app.shows("id:advanced-roles-list")).toBe(false);
  await app.press("id:toggle-detail-mode");
  expect(app.accessibility("id:toggle-advanced-roles")).toMatchObject({ expanded: false });
  await app.press("id:toggle-detail-mode");
  expect(app.accessibility("id:toggle-advanced-roles")).toMatchObject({ expanded: false });
  expect(app.shows("id:advanced-roles-list")).toBe(false);
});

test("all four role cards expose catalog engine pickers in Layer 1 and save follows dirty state", async () => {
  const app = await ready();
  expect(app.enabled("id:templates-save-btn")).toBe(false);
  expect(app.shows("id:templates-undo-btn")).toBe(false);
  expect(app.shows("id:role-card-pm-engine-readonly")).toBe(false);
  expect(app.shows("id:role-card-foreman-launch-note")).toBe(true);
  for (const cardId of ["foreman", "pm", "mgr", "drt"]) {
    for (const slug of ["omp-oh-my-pi", "codex", "claude-code", "dsh", "opencode", "pi"]) {
      expect(app.shows(`id:role-card-${cardId}-engine-${slug}`)).toBe(true);
    }
    expectBalancedChipRows(
      app,
      ENGINE_SLUGS.map((slug) => `id:role-card-${cardId}-engine-${slug}`),
      { rows: 3, maxPerRow: 2, maxHeight: 30 },
    );
  }

  await app.press("id:role-card-foreman-engine-codex");
  await app.waitUntil(() => app.texts().includes("role:foreman:Codex:"), { timeout: 10000 });
  expect(app.texts()).toContain("已调整 1 项");
  expect(app.enabled("id:templates-save-btn")).toBe(true);
  expect(app.shows("id:templates-undo-btn")).toBe(true);

  await app.press("id:role-card-pm-engine-opencode");
  await app.waitUntil(() => app.texts().includes("role:pm:OpenCode:"), { timeout: 10000 });
  await app.press("id:role-card-mgr-engine-pi");
  await app.waitUntil(() => app.texts().includes("role:mgr:Pi:"), { timeout: 10000 });
  await app.press("id:role-card-drt-engine-dsh");
  await app.waitUntil(() => app.texts().includes("role:drt:DSH:"), { timeout: 10000 });
  await app.press("id:role-card-foreman-engine-opencode");
  await app.waitUntil(() => app.texts().includes("role:foreman:OpenCode:"), { timeout: 10000 });

  await app.press("id:templates-save-btn");
  await app.waitUntil(
    () => app.texts().includes("saved:1") && app.texts().includes("与默认推荐一致"),
    { timeout: 10000 },
  );
  expect(app.shows("id:templates-save-notice")).toBe(true);
  expect(app.enabled("id:templates-save-btn")).toBe(false);
  expect(app.shows("id:templates-undo-btn")).toBe(false);
});

test("team view engine picker follows the live agents-hub catalog", async () => {
  const app = await ready();
  await app.press("id:probe-toggle-engine-catalog");
  await app.waitUntil(() => app.shows("id:role-card-foreman-engine-omp-oh-my-pi"), { timeout: 10000 });
  const texts = app.texts();
  for (const entry of ["omp", "codex", "claude", "dsh", "opencode", "pi"] as const) {
    const meta = AGENT_CATALOG.find((item) => item.entry === entry);
    expect(meta).toBeDefined();
    const expected = entry === "dsh" ? "DSH" : meta!.name;
    const slug =
      entry === "dsh"
        ? "dsh"
        : expected
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "");
    expect(texts).toContain(expected);
    expect(app.shows(`id:role-card-foreman-engine-${slug}`)).toBe(true);
  }
  for (const slug of ENGINE_SLUGS) {
    expect(app.shows(`id:role-card-foreman-engine-${slug}`)).toBe(true);
  }
});

test("undo restores the saved role engine through the existing role callbacks", async () => {
  const app = await ready();
  await app.press("id:role-card-foreman-engine-codex");
  await app.waitUntil(() => app.texts().includes("role:foreman:Codex:"), { timeout: 10000 });
  await app.press("id:templates-undo-btn");
  await app.waitUntil(() => app.texts().includes("role:foreman:OMP (oh-my-pi):"), { timeout: 10000 });
});

test("undo restores the saved baseline when the view mounts already dirty", async () => {
  const app = await ready();
  await mountDirtyTemplates(app);
  expect(app.shows("id:templates-undo-btn")).toBe(true);
  expect(app.accessibility("id:role-card-foreman-engine-codex")?.checked).toBe("true");

  await app.press("id:templates-undo-btn");
  await app.waitUntil(() => app.texts().includes("role:foreman:OMP (oh-my-pi):"), {
    timeout: 10000,
  });
  expect(app.accessibility("id:role-card-foreman-engine-omp-oh-my-pi")?.checked).toBe("true");
});

test("undo delegates to onDiscardChanges and clears the dirty state in one call", async () => {
  const app = await ready();
  await app.press("id:probe-discard-mode");
  await mountDirtyTemplates(app);
  expect(app.shows("id:templates-undo-btn")).toBe(true);

  await app.press("id:templates-undo-btn");
  await app.waitUntil(
    () => app.texts().includes("discard:1") && app.texts().includes("与默认推荐一致"),
    { timeout: 10000 },
  );
  expect(app.shows("id:templates-undo-btn")).toBe(false);
  expect(app.enabled("id:templates-save-btn")).toBe(false);
  expect(app.texts()).toContain("role:none");
});

test("team view never renders non-effective model options or model chips", async () => {
  const app = await ready();
  await app.press("id:toggle-detail-mode");
  await app.waitUntil(() => app.texts().includes("Foreman (orche)"), { timeout: 10000 });

  expect(app.texts("id:work-templates-view").join("\n").split("模板不指定模型").length - 1).toBe(1);
  for (const model of ["default-high", "reasoning-pro", "fast-draft", "gpt-5-codex", "codex-mini", "claude-sonnet-4", "claude-opus-4", "dsh-default", "dsh-fast"]) {
    expect(app.texts("id:work-templates-view").join("\n")).not.toContain(model);
    expect(app.shows(`id:role-card-foreman-model-${model}`)).toBe(false);
    expect(app.shows(`id:leaf-role-architect-model-${model}`)).toBe(false);
  }
  expect(app.shows("id:role-card-foreman-model-default-high")).toBe(false);
});

test("imported templates read-only preview lives in detailMode and shows empty/populated files", async () => {
  const app = await ready();

  expect(app.shows("id:toggle-imported-templates")).toBe(false);
  await app.press("id:toggle-detail-mode");
  await app.waitUntil(() => app.shows("id:toggle-imported-templates"), { timeout: 10000 });
  expect(app.shows("id:imported-templates-preview")).toBe(false);
  expect(app.accessibility("id:toggle-imported-templates")).toMatchObject({
    expanded: false,
  });

  await app.press("id:toggle-imported-templates");
  await app.waitUntil(() => app.shows("id:imported-templates-preview"), {
    timeout: 10000,
  });
  expect(app.texts()).toContain("当前未发现本地模板文件");

  await app.press("id:probe-set-imported");
  await app.waitUntil(
    () => app.texts().includes("mstar-orche.md -> Foreman 默认模板"),
    { timeout: 10000 },
  );
  expect(app.texts()).toContain("cross-qc-codex.md -> 安全审查交叉复核");
});

test("HubSettingsView unified settings groups engine, model, nickname, appearance, pet, system, advanced and license controls in a 760px column", async () => {
  const app = await ready();
  await app.press("id:tab-settings");
  await app.waitUntil(() => app.shows("id:hub-settings-view"), { timeout: 10000 });
  await app.waitUntil(() => app.shows("id:settings-unified-page"), { timeout: 10000 });

  const page = app.layout("id:settings-unified-page");
  expect(page).not.toBeNull();
  expect(page!.width).toBeLessThanOrEqual(760);
  expect(page!.width).toBeGreaterThan(600);
  expect(page!.x).toBeGreaterThan(40);

  for (const id of [
    "id:settings-workbench-section",
    "id:settings-appearance-section",
    "id:settings-system-section",
    "id:settings-advanced-section",
    "id:settings-license-section",
  ]) {
    expect(app.shows(id)).toBe(true);
  }
  for (const id of [
    "id:settings-persona-card",
    "id:settings-engine-card",
    "id:settings-appearance-card",
    "id:settings-appearance-swatches",
    "id:settings-mindcore-card",
    "id:settings-window-card",
  ]) {
    expect(app.shows(id)).toBe(false);
  }

  const joined = () => app.texts().join("\n");
  for (const text of [
    "小星与工作台",
    "外观与快捷键",
    "系统",
    "高级 / 开发者选项 (L2)",
    "第三方许可 · DesignMe MIT",
    "OMP (oh-my-pi)",
    "当前模型：default-high",
    "晨星柔光 · Factory Soft",
    "深色",
    "⌥ ⌘ P",
    "⌥ ⌘ M",
    "暂时未实时同步",
  ]) {
    expect(joined()).toContain(text);
  }
  expect(joined()).not.toContain("曜石黑");
  expect(joined()).not.toContain("窗口安排：主窗口加一个小桌宠");
  expect(joined()).not.toContain("已按团队推荐安排。");
  expect(joined()).not.toContain("designme.dev");
  expect(joined()).not.toContain("快捷键被系统占用，当前不可用");
  expectCleanCopy(app.texts());

  expect(app.enabled("id:settings-change-engine")).toBe(true);
  await app.press("id:settings-change-engine");
  await app.press("id:settings-open-model");
  expect(app.texts("id:settings-open-full").join("")).toContain("管理偏好");
  await app.press("id:settings-open-full");
  await app.waitUntil(() => app.texts().includes("engine:1|model:1|memory:1"), { timeout: 10000 });

  expect(app.accessibility("id:settings-pet-toggle")).toMatchObject({
    role: "switch",
    checked: "true",
  });
  expect(app.texts("id:settings-pet-state")).toEqual(["已显示"]);
  expect(joined()).toContain("收起浮窗");
  await app.press("id:settings-pet-toggle");
  await app.waitUntil(() => app.accessibility("id:settings-pet-toggle")?.checked === "false", {
    timeout: 10000,
  });
  expect(app.texts("id:settings-pet-state")).toEqual(["已隐藏"]);
  expect(joined()).toContain("显示浮窗");
  await app.waitUntil(
    () => app.texts().some((text) => /^pet:1\|login:0\|checks:0\|withdraw:0\|measured:[1-9]\d*\|updater:idle$/.test(text)),
    { timeout: 10000 },
  );

  await renameAssistantWithValidation(app);

  await app.scroll("id:hub-settings-view", 400);
  expect(joined()).toContain("尚未检查更新。");
  expect(app.texts()).toContain("已关闭");
  await app.press("id:update-action");
  await app.waitUntil(() => app.texts().some((text) => text.includes("checks:1")), { timeout: 10000 });
  expect(joined()).toContain("正在检查更新…");
  await app.press("id:probe-toggle-updater-error");
  await app.waitUntil(() => app.shows("id:update-error"), { timeout: 10000 });
  expect(app.texts()).toContain("更新未完成，自动清理也未完成。");
  await app.press("id:update-action");
  await app.waitUntil(() => app.texts().some((text) => text.includes("withdraw:1")), { timeout: 10000 });
  expect(app.shows("id:update-error")).toBe(false);
  await app.press("id:login");
  await app.waitUntil(() => app.texts().some((text) => text.includes("|login:1|")), {
    timeout: 10000,
  });
  expect(app.texts("id:login-state")).toEqual(["已开启"]);
  expect(app.texts()).toContain("关闭开机启动");

  expect(app.shows("id:settings-hc-label-sync")).toBe(false);
  expect(joined()).not.toContain("默认自动同步至 hc label");
  await app.press("id:settings-advanced-toggle");
  await app.waitUntil(() => app.shows("id:settings-hc-label-sync"), { timeout: 10000 });
  expect(app.texts()).toContain("默认自动同步至 hc label");
  expect(joined()).toContain("mindcore-mcp · stdio");
  expect(app.shows("id:settings-mindcore-status")).toBe(true);
  expect(app.accessibility("id:settings-hc-label-sync")).toMatchObject({
    role: "switch",
    checked: "true",
  });
  expect(app.texts("id:settings-hc-sync-state")).toEqual(["已开启"]);
  expect(joined()).toContain("关闭同步");
  await app.press("id:settings-hc-label-sync");
  await app.waitUntil(() => app.accessibility("id:settings-hc-label-sync")?.checked === "false", {
    timeout: 10000,
  });
  expect(app.texts("id:settings-hc-sync-state")).toEqual(["已关闭"]);
  expect(joined()).toContain("开启同步");

  await app.press("id:probe-toggle-mindcore");
  await app.waitUntil(() => joined().includes("实时同步已就绪"), { timeout: 10000 });
  await app.press("id:toggle-detail-mode");
  await app.waitUntil(() => joined().includes("实时连接已就绪"), { timeout: 10000 });
  expect(app.texts()).toContain("驱动与设置");
  expect(joined()).toContain("Mindcore 0.7.0");

  expect(app.shows("id:appearance-license")).toBe(false);
  await app.press("id:appearance-license-toggle");
  await app.waitUntil(() => app.shows("id:appearance-license"), { timeout: 10000 });
  expect(joined()).toContain("Copyright (c) 2026 DesignMe");
  expect(joined()).toContain("第三方许可 · DesignMe MIT");
  expect(joined()).not.toContain("designme.dev");
  expect(joined()).not.toContain("查看 MIT 许可");
});

test("HubSettingsView renders the unified page when no optional host props are supplied", async () => {
  const app = await ready();
  await app.press("id:tab-settings");
  await app.waitUntil(() => app.shows("id:hub-settings-view"), { timeout: 10000 });
  await app.press("id:probe-toggle-unified-settings");
  await app.waitUntil(() => app.shows("id:settings-unified-page"), { timeout: 10000 });

  for (const id of [
    "id:settings-persona-card",
    "id:settings-window-card",
    "id:settings-mindcore-card",
    "id:settings-engine-card",
    "id:settings-appearance-card",
    "id:settings-appearance-swatches",
  ]) {
    expect(app.shows(id)).toBe(false);
  }
  expect(app.shows("id:settings-hc-label-sync-row")).toBe(false);
  expect(app.shows("id:settings-hc-label-sync")).toBe(false);
  const joined = () => app.texts().join("\n");
  expect(joined()).toContain("偏好设置");
  expect(joined()).not.toContain("曜石黑");
  expect(joined()).not.toContain("窗口安排：主窗口加一个小桌宠");
  expect(joined()).not.toContain("快捷键被系统占用，当前不可用");
  expectCleanCopy(app.texts());

  await app.press("id:settings-advanced-toggle");
  await app.waitUntil(() => app.shows("id:settings-advanced-body"), { timeout: 10000 });
  expect(app.shows("id:settings-hc-label-sync-row")).toBe(true);
  expect(app.shows("id:settings-hc-label-sync")).toBe(true);
  expect(app.accessibility("id:settings-hc-label-sync")).toMatchObject({
    role: "switch",
    checked: "true",
  });
  await app.press("id:settings-hc-label-sync");
  await app.waitUntil(() => app.accessibility("id:settings-hc-label-sync")?.checked === "false", {
    timeout: 10000,
  });
  expect(app.texts("id:settings-hc-sync-state")).toEqual(["已关闭"]);

  await renameAssistantWithValidation(app);

  await app.press("id:probe-toggle-mindcore");
  await app.waitUntil(() => app.texts().includes("实时同步已就绪"), { timeout: 10000 });
  await app.press("id:toggle-detail-mode");
  await app.waitUntil(() => app.texts().includes("驱动与设置"), { timeout: 10000 });
  expect(app.texts().join("\n")).toContain("Mindcore 0.7.0");
  expect(app.shows("id:settings-engine-name")).toBe(true);
  expect(app.shows("id:settings-model-summary")).toBe(true);

  await app.press("id:settings-change-engine");
  await app.press("id:settings-open-model");
  expect(app.texts("id:settings-open-full").join("")).toContain("管理偏好");
  await app.press("id:settings-open-full");
  await app.waitUntil(() => app.texts().includes("engine:1|model:1|memory:1"), { timeout: 10000 });
});

test("HubSettingsView shows unavailable shortcut copy, retry buttons and alternative hints", async () => {
  const app = await ready();
  await app.press("id:tab-settings");
  await app.waitUntil(() => app.shows("id:settings-unified-page"), { timeout: 10000 });
  expect(app.texts().join("\n")).not.toContain("快捷键被系统占用，当前不可用");
  expect(app.texts().join("\n")).toContain("⌥ ⌘ P");
  expect(app.texts().join("\n")).toContain("⌥ ⌘ M");

  await app.press("id:probe-console-shortcut-unavailable");
  await app.press("id:probe-pet-shortcut-unavailable");
  await app.waitUntil(() => app.texts().join("\n").includes("快捷键被系统占用，当前不可用"), {
    timeout: 10000,
  });
  expect(app.shows("id:settings-console-shortcut-state")).toBe(true);
  expect(app.shows("id:settings-pet-shortcut-state")).toBe(true);
  expect(app.shows("id:settings-console-shortcut-retry")).toBe(true);
  expect(app.shows("id:settings-pet-shortcut-retry")).toBe(true);
  expect(app.texts("id:settings-console-shortcut-hint").join("")).toContain("托盘");
  expect(app.texts("id:settings-pet-shortcut-hint").join("")).toContain("偏好设置");
  expectCleanCopy(app.texts());

  await app.press("id:settings-console-shortcut-retry");
  await app.press("id:settings-pet-shortcut-retry");
  await app.waitUntil(
    () => app.texts().join("\n").includes("consoleRetry:1") && app.texts().join("\n").includes("petRetry:1"),
    { timeout: 10000 },
  );
});
