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

test("renders exactly 4 top-level role cards, policy banner, routing card, and clean copy", async () => {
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
  for (const label of ["总管", "开发", "核验", "专项"]) {
    expect(texts).toContain(label);
  }
  expect(texts).not.toContain("Foreman (orche)");
  expect(texts).toContain("与默认推荐一致");
  expect(texts).toContain("会话保持、中断恢复等底层安排由团队自动处理，无需你手动操心。");
  expect(texts).toContain("小修");
  expect(texts).toContain("→ 专家");
  expect(texts).toContain("标准功能");
  expect(texts).toContain("调研与审计");
  expect(texts).toContain("默认按推荐方式安排，无需手动调整。");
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

test("12 canonical leaf roles accordion starts collapsed in Layer 1 and expands with override controls in detailMode", async () => {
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

  await app.press("id:toggle-detail-mode");
  await app.waitUntil(() => app.shows("id:advanced-roles-list"), {
    timeout: 10000,
  });
  expect(app.accessibility("id:toggle-advanced-roles")).toMatchObject({
    expanded: true,
  });
  expect(app.texts().join("\n")).toContain(
    "高级：按专业角色覆写引擎（12 个席位 · 当前已覆写 0 项）",
  );

  for (const role of CANONICAL_LEAF_ROLES) {
    expect(app.shows(`id:leaf-role-${role}`)).toBe(true);
  }

  // Disabled while in plugin mode
  expect(app.enabled("id:leaf-role-architect-engine-codex")).toBe(false);

  // Switch architect to override mode -> engine/model controls enable
  await app.press("id:leaf-mode-architect-override");
  await app.waitUntil(
    () => app.enabled("id:leaf-role-architect-engine-codex"),
    { timeout: 10000 },
  );
  expect(app.texts().join("\n")).toContain("当前已覆写 1 项");
  expect(app.texts()).toContain("leaf:architect:override::");

  await app.press("id:leaf-role-architect-engine-codex");
  await app.waitUntil(
    () => app.texts().includes("leaf:architect::Codex:gpt-5-codex"),
    { timeout: 10000 },
  );

  await app.press("id:leaf-role-architect-model-codex-mini");
  await app.waitUntil(
    () => app.texts().includes("leaf:architect:::codex-mini"),
    { timeout: 10000 },
  );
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

test("role card engine/model changes and save button invoke callbacks in detailMode", async () => {
  const app = await ready();
  expect(app.shows("id:role-card-pm-engine-codex")).toBe(false);
  await app.press("id:toggle-detail-mode");
  await app.waitUntil(() => app.shows("id:role-card-pm-engine-codex"), { timeout: 10000 });

  await app.press("id:role-card-pm-engine-codex");
  await app.waitUntil(
    () => app.texts().includes("role:pm:Codex:gpt-5-codex"),
    { timeout: 10000 },
  );
  expect(app.texts()).toContain("已调整 1 项");

  await app.press("id:role-card-pm-model-codex-mini");
  await app.waitUntil(
    () => app.texts().includes("role:pm::codex-mini"),
    { timeout: 10000 },
  );
  expect(app.texts()).toContain("已调整 2 项");

  await app.press("id:templates-save-btn");
  await app.waitUntil(() => app.texts().includes("saved:1"), {
    timeout: 10000,
  });
  expect(app.shows("id:templates-save-notice")).toBe(true);
  expect(app.texts()).toContain("与默认推荐一致");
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
    () => app.texts().includes("• mstar-orche.md -> Foreman 默认模板"),
    { timeout: 10000 },
  );
  expect(app.texts()).toContain("• cross-qc-codex.md -> 安全审查交叉复核");
});

test("HubSettingsView validates empty rename, saves valid name, toggles Mindcore status, and invokes actions", async () => {
  const app = await ready();

  await app.press("id:tab-settings");
  await app.waitUntil(() => app.shows("id:hub-settings-view"), {
    timeout: 10000,
  });

  expect(app.shows("id:settings-persona-card")).toBe(true);
  expect(app.shows("id:settings-engine-card")).toBe(true);
  expect(app.shows("id:settings-appearance-card")).toBe(true);
  expect(app.shows("id:settings-appearance-swatches")).toBe(true);
  expect(app.shows("id:settings-mindcore-card")).toBe(true);
  expect(app.shows("id:settings-window-card")).toBe(true);
  expect(app.texts()).toContain("偏好设置");
  expect(app.texts()).toContain("外观");
  expect(app.texts()).toContain("曜石黑");
  expect(app.texts()).toContain("项目偏好与经验");
  expect(app.texts()).toContain("暂时未实时同步");
  expect(app.texts()).toContain("窗口安排：主窗口加一个小桌宠");
  expect(app.texts().join("\n")).not.toContain("无需手动调整");
  expect(app.texts().join("\n")).not.toContain("重新交代");
  expect(app.texts().join("\n")).not.toContain("Mindcore");
  expect(app.texts().join("\n")).not.toContain("引擎");
  expect(app.texts().join("\n")).not.toContain("模型");
  expect(app.shows("id:settings-engine-name")).toBe(false);
  expect(app.shows("id:settings-model-summary")).toBe(false);
  expect(app.shows("id:settings-change-engine")).toBe(false);
  expect(app.shows("id:settings-open-model")).toBe(false);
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
  expect(app.texts().join("\n")).toContain("Mindcore 0.2.0");
  expect(app.texts().join("\n")).toContain("引擎");
  expect(app.texts().join("\n")).toContain("模型");
  expect(app.shows("id:settings-engine-name")).toBe(true);
  expect(app.shows("id:settings-model-summary")).toBe(true);

  // Action buttons
  await app.press("id:settings-change-engine");
  await app.press("id:settings-open-model");
  await app.press("id:settings-open-full");
  await app.waitUntil(
    () => app.texts().includes("engine:1|model:1|full:1"),
    { timeout: 10000 },
  );
});
