import { expect, open, test } from "nsh/test";

const ENTRY = "./WorkTemplatesView.test-entry.tsx";
const DESKTOP = { platform: "macos", width: 920, height: 760 } as const;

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
    "工头", "项目经理", "验证管家", "执行席位",
    "总管", "开发", "核验", "专项", "与默认推荐一致",
    "会话保持、中断恢复等底层安排由团队自动处理，无需你手动操心。",
    "小修", "→ 专家", "标准功能", "调研与审计",
    "OMP (oh-my-pi)", "Codex", "Claude Code", "DSH", "OpenCode", "Pi",
  ]) expect(texts).toContain(text);
  // The default guidance appears once globally, never repeated on all 4 cards.
  expect(texts.filter((text) => text === "默认按推荐方式安排，无需手动调整。").length).toBe(1);
  expect(texts.join("\n")).not.toContain("不再提供假开关");
  for (const cardId of ["foreman", "pm", "mgr", "drt"]) {
    expect(app.shows(`id:role-card-${cardId}-engine-codex`)).toBe(true);
    expect(app.shows(`id:role-card-${cardId}-engine-opencode`)).toBe(true);
    expect(app.shows(`id:role-card-${cardId}-engine-pi`)).toBe(true);
  }
  expect(app.enabled("id:templates-save-btn")).toBe(false);
  expect(app.shows("id:templates-undo-btn")).toBe(false);
  expect(texts.join("\n")).not.toContain("引擎");
  expect(texts.join("\n")).not.toContain("模型");
  expectCleanCopy(texts);

  await app.press("id:toggle-detail-mode");
  await app.waitUntil(() => app.texts().includes("Foreman (orche)"), { timeout: 10000 });
  expect(app.texts()).toContain("工作安排模板");
  expect(app.shows("id:advanced-roles-list")).toBe(true);
  expect(app.texts().join("\n")).toContain("引擎");
  expect(app.texts().join("\n")).toContain("模型");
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
  expect(l1Seats).toContain("跟随席位");
  expect(l1Seats).not.toContain("不再提供假开关");
  expect(l1Seats).not.toContain("只读");
  for (const role of CANONICAL_LEAF_ROLES) expect(l1Seats).not.toContain(role);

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
  expect(app.texts()).toContain("收起 ▴");

  await app.press("id:toggle-advanced-roles");
  await app.waitUntil(() => !app.shows("id:advanced-roles-list"), { timeout: 10000 });
  expect(app.accessibility("id:toggle-advanced-roles")).toMatchObject({ expanded: false });
  expect(app.texts()).toContain("展开 ▾");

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

test("undo restores the saved role engine through the existing role callbacks", async () => {
  const app = await ready();
  await app.press("id:role-card-foreman-engine-codex");
  await app.waitUntil(() => app.texts().includes("role:foreman:Codex:"), { timeout: 10000 });
  await app.press("id:templates-undo-btn");
  await app.waitUntil(() => app.texts().includes("role:foreman:OMP (oh-my-pi):"), { timeout: 10000 });
});

test("team view never renders non-effective model options or model chips", async () => {
  const app = await ready();
  await app.press("id:toggle-detail-mode");
  await app.waitUntil(() => app.texts().includes("Foreman (orche)"), { timeout: 10000 });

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
  await app.waitUntil(() => app.texts().includes("• mstar-orche.md -> Foreman 默认模板"), { timeout: 10000 });
  expect(app.texts()).toContain("• cross-qc-codex.md -> 安全审查交叉复核");
});

test("HubSettingsView validates empty rename, saves valid name, toggles Mindcore status, and invokes actions", async () => {
  const app = await ready();

  await app.press("id:tab-settings");
  await app.waitUntil(() => app.shows("id:hub-settings-view"), {
    timeout: 10000,
  });

  for (const id of ["id:settings-persona-card", "id:settings-engine-card", "id:settings-appearance-card", "id:settings-appearance-swatches", "id:settings-mindcore-card", "id:settings-window-card"]) {
    expect(app.shows(id)).toBe(true);
  }
  for (const id of ["id:settings-engine-name", "id:settings-model-summary", "id:settings-change-engine", "id:settings-open-model"]) {
    expect(app.shows(id)).toBe(false);
  }
  for (const text of ["偏好设置", "外观", "曜石黑", "项目偏好与经验", "暂时未实时同步", "窗口安排：主窗口加一个小桌宠"]) {
    expect(app.texts()).toContain(text);
  }
  for (const absent of ["无需手动调整", "重新交代", "Mindcore", "引擎", "模型"]) {
    expect(app.texts().join("\n")).not.toContain(absent);
  }
  expectCleanCopy(app.texts());

  // Empty name validation
  await app.clear("id:settings-name-input");
  await app.paste("id:settings-name-input", { text: "   " });
  await app.press("id:settings-name-save");
  await app.waitUntil(() => app.shows("id:settings-name-error"), {
    timeout: 10000,
  });
  expect(app.texts()).toContain("名字不能为空");
  expect(app.texts()).toContain("renamed:none");

  // Valid name save
  await app.clear("id:settings-name-input");
  await app.paste("id:settings-name-input", { text: "星河" });
  await app.press("id:settings-name-save");
  await app.waitUntil(() => app.texts().includes("renamed:星河"), {
    timeout: 10000,
  });
  expect(app.shows("id:settings-name-saved")).toBe(true);

  // Mindcore live status flip: Layer 1 boss status, then Layer 2 expert status.
  await app.press("id:probe-toggle-mindcore");
  await app.waitUntil(() => app.texts().includes("实时同步已就绪"), {
    timeout: 10000,
  });
  await app.press("id:toggle-detail-mode");
  await app.waitUntil(() => app.texts().includes("实时连接已就绪"), {
    timeout: 10000,
  });
  expect(app.texts()).toContain("驱动与设置");
  expect(app.texts().join("\n")).toContain("Mindcore 0.6.2");
  expect(app.texts().join("\n")).toContain("引擎");
  expect(app.texts().join("\n")).toContain("模型");
  expect(app.shows("id:settings-engine-name")).toBe(true);
  expect(app.shows("id:settings-model-summary")).toBe(true);

  // Action buttons
  await app.press("id:settings-change-engine");
  await app.press("id:settings-open-model");
  await app.press("id:settings-open-full");
  await app.waitUntil(() => app.texts().includes("engine:1|model:1|full:1"), { timeout: 10000 });
});
