import { expect, open, test } from "nsh/test";

const ENTRY = "./DynamicSurfaceSlot.test-entry.tsx";
const DESKTOP = { platform: "macos", width: 980, height: 760 } as const;
const NARROW = { platform: "macos", width: 720, height: 560 } as const;

const FORBIDDEN_COPY = [
  "Agents Hub",
  "大脑",
  "Foreman 脑",
  "designme.dev",
  "hc --keep",
  "/skill:",
] as const;

test("DynamicSurfaceSlot renders nothing by default and preserves V3 custom render", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:slot-host-ready"), { timeout: 10000 });
  expect(app.shows("id:dynamic-surface-slot")).toBe(false);

  await app.press("id:mode-custom");
  await app.waitUntil(() => app.shows("id:dynamic-surface-slot"), { timeout: 10000 });
  expect(app.shows("id:custom-surface-text")).toBe(true);
  expect(app.texts().join("\n")).toContain("surface:canvas:小星");
});

test("Full 12-component board renders with 0-Token Live-Ref hydration and live signal updates", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.press("id:mode-full");
  await app.waitUntil(() => app.shows("id:openui-board-surf-full"), { timeout: 15000 });

  for (const id of [
    "id:openui-liveref-pill-surf-full", "id:openui-warnings-surf-full", "id:openui-metric-strip",
    "id:openui-split-grid", "id:openui-factory-live-mstar", "id:openui-mind-card-mstar",
    "id:openui-compare-table", "id:openui-decision-card-card-l2-1", "id:openui-checklist",
    "id:openui-timeline", "id:openui-callout-info", "id:openui-artifact-link-mstar_view", "id:openui-action-bar",
  ]) expect(app.shows(id)).toBe(true);

  const initialBody = app.texts().join("\n");
  for (const text of ["Live-Ref · 0 Token", "已拦截 1 项不安全或越界内容", "待确认", "03:12", "rev 7", "仅使用语义令牌", "无预选默认项"]) {
    expect(initialBody).toContain(text);
  }
  expect(initialBody).not.toContain("LLM旧值");
  expect(initialBody).not.toContain("99:99");
  for (const banned of FORBIDDEN_COPY) {
    expect(initialBody).not.toContain(banned);
  }

  // Updating liveSource signal updates status, elapsed, workers, and Mindcore rev at 0 Token.
  await app.press("id:bump-live");
  await app.waitUntil(() => app.texts().join("\n").includes("09:45"), { timeout: 10000 });
  const updatedBody = app.texts().join("\n");
  for (const text of ["运行中", "rev 12", "活跃 Worker 4"]) expect(updatedBody).toContain(text);
});

test("flexible hosting never clamps the board to 256px and keeps its ActionBar reachable by scrolling", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.press("id:mode-full");
  await app.waitUntil(() => app.shows("id:openui-board-surf-full"), { timeout: 15000 });

  const slot = app.layout("id:dynamic-surface-slot");
  expect(slot).not.toBeNull();
  expect(slot!.height).toBeGreaterThan(256);
  const before = app.layout("id:openui-action-bar");
  expect(before === null || before.y + before.height > 760 || before.hidden || before.clipped).toBe(true);

  await app.scroll("id:dynamic-surface-slot", 2400);
  await app.waitUntil(() => {
    const bar = app.layout("id:openui-action-bar");
    return bar !== null && !bar.hidden && bar.height > 0 && bar.y >= 0 && bar.y + bar.height <= 760;
  }, { timeout: 10000 });
});

test("DecisionCard enforces zero preselection and switches to resolved state on live sync", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.press("id:mode-full");
  await app.waitUntil(() => app.shows("id:openui-decision-card-card-l2-1"), { timeout: 15000 });

  // Zero preselection: confirm starts disabled and all radio options are unchecked.
  expect(app.enabled("id:openui-decision-confirm-card-l2-1")).toBe(false);
  expect(app.accessibility("id:openui-decision-option-card-l2-1-opt-approve")).toMatchObject({
    role: "radio",
    checked: "false",
  });
  expect(app.accessibility("id:openui-decision-option-card-l2-1-opt-hold")).toMatchObject({
    role: "radio",
    checked: "false",
  });
  expect(app.texts()).toContain("none");

  // Explicit human option pick enables confirm and dispatches owner_click payload.
  await app.press("id:openui-decision-option-card-l2-1-opt-approve");
  await app.waitUntil(() => app.enabled("id:openui-decision-confirm-card-l2-1"), {
    timeout: 10000,
  });
  expect(app.accessibility("id:openui-decision-option-card-l2-1-opt-approve")).toMatchObject({
    role: "radio",
    checked: "true",
  });
  await app.press("id:openui-decision-confirm-card-l2-1");
  await app.waitUntil(
    () => app.texts().includes("decide:DecisionCard:card-l2-1:opt-approve:true:owner_click"),
    { timeout: 10000 },
  );

  // Live resolution via allL2Cards flips card to green confirmation record
  // while pendingL2Cards stays empty (inbox.pending metric drops to 0).
  await app.press("id:resolve-live-l2");
  await app.waitUntil(() => app.shows("id:openui-decision-resolved-card-l2-1"), { timeout: 10000 });
  const resolvedBody = app.texts().join("\n");
  expect(resolvedBody).toContain("已选「确认接入」");
  expect(resolvedBody).toContain("待拍板 L2");
  expect(app.texts()).toContain("0");
});

test("Safe actions and header pin/dismiss buttons dispatch exact payloads", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.press("id:mode-full");
  await app.waitUntil(() => app.shows("id:openui-board-surf-full"), { timeout: 15000 });

  await app.press("id:openui-pin-surf-full");
  await app.waitUntil(() => app.texts().includes("pin:surf-full:true"), { timeout: 10000 });
  expect(app.shows("id:openui-pinned-badge-surf-full")).toBe(true);

  await app.press("id:openui-dismiss-surf-full");
  await app.waitUntil(() => app.texts().includes("dismiss:surf-full"), { timeout: 10000 });

  await app.press("id:openui-artifact-link-mstar_view");
  await app.waitUntil(() => app.texts().includes("action:ArtifactLink:open_mstar_view:mstar"), {
    timeout: 10000,
  });

  await app.press("id:openui-mind-inspect-mstar");
  await app.waitUntil(() => app.texts().includes("action:ArtifactLink:inspect_mind:mstar"), {
    timeout: 10000,
  });

  await app.press("id:openui-action-open_mstar_view-0");
  await app.waitUntil(() => app.texts().includes("action:ActionBar:open_mstar_view:mstar"), {
    timeout: 10000,
  });

  await app.press("id:openui-action-inspect_mind-1");
  await app.waitUntil(() => app.texts().includes("action:ActionBar:inspect_mind:mstar"), {
    timeout: 10000,
  });

  await app.press("id:openui-action-pin_board-2");
  await app.waitUntil(() => app.texts().includes("action:ActionBar:pin_board:board-full-1"), {
    timeout: 10000,
  });

  await app.press("id:openui-action-dismiss_board-3");
  await app.waitUntil(() => app.texts().includes("action:ActionBar:dismiss_board:board-full-1"), {
    timeout: 10000,
  });

  await app.press("id:openui-action-@ToAssistant-4");
  await app.waitUntil(() => app.texts().includes("ask:展开当前风险"), { timeout: 10000 });
});

test("ActionBar defense-in-depth refuses hardcoded optionId decide_l2", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.press("id:mode-action-defense");
  await app.waitUntil(() => app.shows("id:defense-host"), { timeout: 10000 });
  await app.waitUntil(() => app.shows("id:openui-action-bar"), { timeout: 10000 });

  const body = app.texts().join("\n");
  expect(body).not.toContain("危险硬编码拍板");
  expect(body).toContain("合法查看心智");

  await app.press("id:openui-action-inspect_mind-0");
  await app.waitUntil(() => app.texts().includes("defense-act:inspect_mind"), { timeout: 10000 });
});

test("Malformed DSL fallback renders graceful structured card and narrow layout stacks", async () => {
  const app = await open(ENTRY, NARROW);
  await app.press("id:mode-fallback");
  await app.waitUntil(() => app.shows("id:openui-fallback-surf-bad"), { timeout: 10000 });

  const body = app.texts().join("\n");
  expect(body).toContain("动态看板已安全降级为文本卡片");
  expect(app.shows("id:openui-fallback-dismiss-surf-bad")).toBe(true);
  await app.press("id:openui-fallback-dismiss-surf-bad");
  await app.waitUntil(() => app.texts().includes("dismiss:surf-bad"), { timeout: 10000 });

  await app.press("id:toggle-narrow");
  await app.press("id:mode-full");
  await app.waitUntil(() => app.shows("id:openui-board-surf-full"), { timeout: 15000 });
  expect(app.shows("id:openui-split-grid")).toBe(true);
});
