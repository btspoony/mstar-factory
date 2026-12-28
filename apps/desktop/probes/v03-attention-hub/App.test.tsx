import { expect, open, test } from "nsh/test";
import { FORBIDDEN_UI_COPY } from "./fixtures";

// Opens the isolated v0.3 Attention Hub visual probe and exercises all 5 locked
// hub-canvas-p2.html@p2 scenarios (s1-s5) plus narrow 720x560 layout checks.
const PROBE = "./App.tsx";

async function openWide() {
  const app = await open(PROBE, { platform: "macos", width: 1360, height: 860 });
  await app.waitUntil(() => app.shows("id:scene-dashboard"));
  return app;
}

function assertNoForbiddenCopy(texts: readonly string[]) {
  const combined = texts.join("\n").toLowerCase();
  for (const token of FORBIDDEN_UI_COPY) {
    expect(combined).not.toContain(token.toLowerCase());
  }
}

test("s1 renders the concurrent Layout 3a canvas with 3 factories, shared Mind, hetero Codex worker, and zero forbidden copy", async () => {
  const app = await openWide();
  expect(app.windowIds()).toEqual(["v03-probe"]);

  const root = app.layout("id:v03-probe-root");
  expect(root?.width).toBe(1360);
  expect(root?.height).toBe(860);

  for (const id of [
    "id:scene-zone-mstar-factory", "id:scene-zone-mindcore", "id:scene-zone-demo-web",
    "id:scene-actor-orche-1", "id:scene-actor-orche-2",
    "id:scene-subteam-pill-orche-1", "id:scene-subteam-pill-orche-2",
    "id:scene-cross-zone-edges",
    "id:hub-assistant-panel", "id:scene-status-legend", "id:canvas-pet-bubble",
  ]) expect(app.shows(id)).toBeTruthy();

  const texts = app.texts();
  expect(texts).toContain("小星");
  expect(texts).not.toContain("3 条待归并候选 (capture)");
  // v0.7: Level 0 renders Foreman cards + sub-team capsules only; memory cards live in Level 1.
  expect(app.count("id:scene-memory-mstar-factory")).toBe(0);
  expect(app.count("id:scene-actor-w-qc2")).toBe(0);
  expect(texts.join("\n")).not.toContain("(t4c2) (t4c2)");
  expect(texts.join("\n")).not.toContain("(t5d8) (t5d8)");
  expect(texts).not.toContain("新建对话");
  assertNoForbiddenCopy(texts);

  // Sub-team capsule drills into Level 1 where memory and child cards live.
  await app.press("id:scene-subteam-pill-orche-1");
  await app.waitUntil(() => app.shows("id:scene-subcanvas-breadcrumb") && app.shows("id:scene-subcanvas-stage"), { timeout: 10000 });
  expect(app.shows("id:scene-actor-w-qc2")).toBeTruthy();
  expect(app.shows("id:scene-memory-select-mstar-factory")).toBeTruthy();
  const memoryTexts = app.texts("id:scene-subcanvas-memory-slot").join("\n");
  expect(memoryTexts).toContain("项目偏好与经验");
  expect(memoryTexts).toContain("3 条待确认");
  const hierarchy = app.accessibility("id:scene-subcanvas-hierarchy-edges")?.value ?? "";
  expect(hierarchy).toContain("kind=orthogonal_bus");
  expect(hierarchy).toContain("buses=3");
  assertNoForbiddenCopy(app.texts());
});

test("s2 enforces L2 zero preselection, expands zero-LLM gate and 4-segment context modal, and syncs inline rename", async () => {
  const app = await openWide();
  await app.press("id:scenario-s2");
  await app.waitUntil(() => app.shows("id:l2-card-l2-ci-cache"));

  // Zero preselection enforced on both L2 cards
  expect(app.enabled("id:l2-confirm-l2-ci-cache")).toBe(false);
  expect(app.enabled("id:l2-confirm-l2-demo-perm")).toBe(false);

  // Zero-LLM gate pill expands all 6 events
  expect(app.count("id:zero-llm-gate-log")).toBe(0);
  await app.press("id:zero-llm-gate-pill");
  await app.waitUntil(() => app.shows("id:zero-llm-gate-log"));
  expect(app.texts()).toContain("已过滤 6 条播报");
  const gateLogText = app.texts("id:zero-llm-gate-log").join("\n");
  expect(
    gateLogText.match(/已自动收起一条琐碎状态播报/g) ?? [],
  ).toHaveLength(6);
  expect(gateLogText).not.toContain("hc.status");

  // 4-segment context modal opens and closes cleanly
  await app.press("id:assistant-context-pill");
  await app.waitUntil(() => app.shows("id:context-handoff-modal"));
  for (const idx of [1, 2, 3, 4]) {
    expect(app.shows(`id:context-segment-${idx}`)).toBeTruthy();
    const box = app.layout(`id:context-segment-${idx}`);
    expect(box).not.toBeNull();
    expect(box!.height).toBeGreaterThan(30);
  }
  await app.press("id:context-modal-close");
  await app.waitFor("id:context-handoff-modal", { state: "gone" });

  // Inline rename syncs assistant header, pet bubble, and topbar toggle
  await app.press("id:assistant-rename-trigger");
  await app.waitUntil(() => app.shows("id:assistant-rename-input"));
  await app.clear("id:assistant-rename-input");
  await app.paste("id:assistant-rename-input", { text: "阿星" });
  await app.press("id:assistant-rename-save");
  await app.waitUntil(() => app.texts().includes("阿星"));
  expect(app.texts().join("\n")).toContain("阿星：2 项待拍板");

  // Select L2 option and confirm decision
  await app.press("id:l2-option-l2-ci-cache-open-pr");
  expect(app.enabled("id:l2-confirm-l2-ci-cache")).toBe(true);
  await app.press("id:l2-confirm-l2-ci-cache");
  await app.waitUntil(() => app.shows("id:l2-record-l2-ci-cache"));
  const recordText = app.texts("id:l2-record-l2-ci-cache").join("\n");
  expect(recordText).toContain("决策记录");
  expect(recordText).toContain("已记录你的拍板，团队会按此继续。");

  assertNoForbiddenCopy(app.texts());
});

test("s3 shows 4 top-level role cards with 12 canonical leaf roles collapsed by default", async () => {
  const app = await openWide();
  await app.press("id:scenario-s3");
  await app.waitUntil(() => app.shows("id:work-templates-view"));

  for (const id of ["id:role-card-foreman", "id:role-card-pm", "id:role-card-mgr", "id:role-card-drt"]) {
    expect(app.shows(id)).toBeTruthy();
  }
  expect(app.count("id:advanced-roles-list")).toBe(0);

  await app.press("id:toggle-advanced-roles");
  await app.waitUntil(() => app.shows("id:advanced-roles-list"));
  for (const role of [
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
  ]) {
    expect(app.shows(`id:leaf-role-${role}`)).toBeTruthy();
  }

  assertNoForbiddenCopy(app.texts());
});

test("s4 opens node brief drawer for orche-2 and switches to Mindcore candidate promote/drop/absorb", async () => {
  const app = await openWide();
  await app.press("id:scenario-s4");
  await app.waitUntil(() => app.shows("id:node-inspector-drawer"));

  // 5-section brief drawer checks
  for (const id of ["id:brief-identity", "id:brief-conclusion", "id:brief-inline-l2", "id:brief-open-mstar-view", "id:brief-takeover-herdr", "id:brief-jump-mind"]) {
    expect(app.shows(id)).toBeTruthy();
  }
  expect(app.count("id:brief-tech-body")).toBe(0);

  await app.press("id:brief-tech-toggle");
  await app.waitUntil(() => app.shows("id:brief-tech-body"));

  // Switch to Mindcore tab and exercise promote, drop, and absorb
  await app.press("id:inspector-tab-mind");
  await app.waitUntil(() => app.shows("id:mind-candidates"));
  for (const id of ["id:cand-row-cand-1", "id:cand-row-cand-2", "id:cand-row-cand-3"]) expect(app.shows(id)).toBeTruthy();

  await app.press("id:cand-promote-cand-1");
  await app.waitUntil(() => !app.shows("id:cand-promote-cand-1"));
  const cand1Text = app.texts("id:cand-row-cand-1").join("\n");
  expect(cand1Text).toContain("已记住");
  expect(cand1Text).not.toContain("已 promote");
  expect(app.shows("id:cand-promote-cand-2")).toBe(true);

  await app.press("id:cand-drop-cand-2");
  await app.waitUntil(() => !app.shows("id:cand-drop-cand-2"));
  const cand2Text = app.texts("id:cand-row-cand-2").join("\n");
  expect(cand2Text).toContain("暂不记录");
  expect(cand2Text).not.toContain("已 drop");
  expect(app.shows("id:cand-drop-cand-3")).toBe(true);

  await app.press("id:mind-absorb-all");
  await app.waitUntil(() =>
    app.texts().join("\n").includes("0 条新经验等你点头"),
  );
  expect(app.texts()).toContain("新经验等你点头（0 条待确认）");
  const mindTexts = app.texts().join("\n");
  expect(mindTexts).not.toContain("rev 19");
  expect(mindTexts).not.toContain("rev 20");

  assertNoForbiddenCopy(app.texts());
});

test("s5 switches to narrow 720x560 fallback and list view preserves full parity", async () => {
  const app = await openWide();
  await app.press("id:scenario-s5");
  await app.waitUntil(() => app.shows("id:narrow-banner"));
  expect(app.shows("id:scene-dashboard")).toBeTruthy();
  expect(app.count("id:hub-assistant-panel")).toBe(0);

  const frame = app.layout("id:v03-shell-frame");
  expect(frame?.width).toBe(720);
  expect(frame?.height).toBe(560);

  await app.press("id:nav-tab-list");
  await app.waitUntil(() => app.shows("id:list-fallback-view"));
  expect(app.count("id:list-fallback-header")).toBe(0);
  for (const id of ["id:list-row-orche-1", "id:list-row-orche-2", "id:list-row-w-qc2", "id:list-row-orche-dw", "id:list-jump-l2-l2-ci-cache"]) {
    expect(app.shows(id)).toBeTruthy();
  }
  expect(app.texts().join("\n")).not.toContain("(t4c2) (t4c2)");
  expect(app.texts().join("\n")).not.toContain("(t5d8) (t5d8)");

  assertNoForbiddenCopy(app.texts());
});

test("settings view renames the unified persona and syncs back to assistant panel", async () => {
  const app = await openWide();
  await app.press("id:nav-tab-settings");
  await app.waitUntil(() => app.shows("id:hub-settings-view"));
  await app.clear("id:settings-name-input");
  await app.paste("id:settings-name-input", { text: "晨曦" });
  await app.press("id:settings-name-save");
  await app.waitUntil(() => app.shows("id:settings-name-saved"));

  await app.press("id:nav-tab-canvas");
  await app.waitUntil(() => app.shows("id:scene-dashboard"));
  expect(app.texts().join("\n")).toContain("晨曦");
  assertNoForbiddenCopy(app.texts());
});

test("direct 720x560 window renders cleanly without overflow errors", async () => {
  const app = await open(PROBE, { platform: "macos", width: 720, height: 560 });
  await app.waitUntil(() => app.shows("id:narrow-banner"));
  const root = app.layout("id:v03-probe-root");
  expect(root?.width).toBe(720);
  expect(root?.height).toBe(560);
  expect(app.shows("id:hub-assistant-panel")).toBeTruthy();
  assertNoForbiddenCopy(app.texts());
});
