import { expect, open, test } from "nsh/test";

const ENTRY = "./CanvasStage.test-entry.tsx";
const DESKTOP = { platform: "macos", width: 980, height: 680 } as const;
const FORBIDDEN_COPY = [
  "Agents Hub",
  "大脑",
  "Foreman 脑",
  "designme.dev",
  "hc --keep",
  "/skill:",
] as const;

test("DynamicSurfaceSlot renders nothing by default and renders custom output when supplied", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.press("id:mode-slot-empty");
  await app.waitUntil(() => app.shows("id:slot-host-ready"), { timeout: 10000 });
  expect(app.shows("id:dynamic-surface-slot")).toBe(false);

  await app.press("id:mode-slot-custom");
  await app.waitUntil(() => app.shows("id:dynamic-surface-slot"), { timeout: 10000 });
  expect(app.shows("id:custom-surface-text")).toBe(true);
  expect(app.texts().join("\n")).toContain("surface:canvas:小星");
});

test("CanvasStage renders empty state and invokes onCreateFactory", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.press("id:mode-empty");
  await app.waitUntil(() => app.shows("id:canvas-empty"), { timeout: 10000 });
  expect(app.texts().join("\n")).toContain("暂无工厂，创建一个工厂后即可在画布中查看产线与心智拓扑。");

  await app.press("id:canvas-create-factory");
  await app.waitUntil(() => app.texts().includes("create-factory"), { timeout: 10000 });
});

test("CanvasStage renders multi-factory clusters, shared Mind card, hetero worker, zoom/reset, selection, and pet bubble", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:factory-cluster-mstar"), { timeout: 15000 });

  expect(app.shows("id:factory-cluster-docs")).toBe(true);
  expect(app.shows("id:node-mind-mstar")).toBe(true);
  expect(app.shows("id:node-mstar:o1")).toBe(true);
  expect(app.shows("id:node-mstar:o2")).toBe(true);
  expect(app.shows("id:node-mstar:w1")).toBe(true);
  expect(app.shows("id:canvas-hint")).toBe(true);
  expect(app.shows("id:dynamic-surface-slot")).toBe(false);

  const body = app.texts().join("\n");
  expect(body).toContain("项目偏好与经验");
  expect(body).toContain("已记住 4 条偏好 · 1 条新经验等你点头");
  expect(body).toContain("条产线在推进");
  expect(body).toContain("此刻全局速览");
  expect(body).toContain("条线在推进");
  expect(body).toContain("跨引擎");
  expect(body).toContain("进行中");
  expect(body).toContain("等你拿主意");
  expect(body).toContain("卡住了");
  expect(body).toContain("已完成");
  expect(body).toContain("100%");
  for (const jargon of ["Knowledge rev", "Cognition", "capture", "mindcore-nshm", "待拍板 L2"]) {
    expect(body).not.toContain(jargon);
  }
  for (const banned of FORBIDDEN_COPY) {
    expect(body).not.toContain(banned);
  }

  // detailMode auto-reveals expert memory and branch details.
  await app.press("id:toggle-detail-mode");
  await app.waitUntil(() => app.texts().join("\n").includes("Knowledge rev 7"), { timeout: 10000 });
  expect(app.texts().join("\n")).toContain("1 条待归并候选 (capture)");
  expect(app.texts().join("\n")).toContain("Cognition 4 条生效判断");
  expect(app.texts().join("\n")).toContain("mindcore-nshm");
  expect(app.texts()).toContain("feat/v03-canvas-ui");
  await app.press("id:toggle-detail-mode");
  await app.waitUntil(() => !app.texts().join("\n").includes("Knowledge rev 7"), { timeout: 10000 });

  await app.press("id:canvas-zoom-in");
  await app.waitUntil(() => app.texts().includes("110%"), { timeout: 10000 });
  expect(app.texts()).toContain("zoom:110");

  await app.press("id:canvas-zoom-out");
  await app.waitUntil(() => app.texts().includes("zoom:100"), { timeout: 10000 });
  expect(app.texts()).toContain("100%");

  await app.press("id:canvas-zoom-in");
  await app.waitUntil(() => app.texts().includes("110%"), { timeout: 10000 });
  await app.press("id:canvas-reset-view");
  await app.waitUntil(() => app.texts().includes("reset"), { timeout: 10000 });
  expect(app.texts()).toContain("100%");

  await app.press("id:node-mind-mstar");
  await app.waitUntil(() => app.texts().includes("select:mind:mind:mstar"), { timeout: 10000 });

  await app.press("id:node-mstar:w1");
  await app.waitUntil(() => app.texts().includes("select:brief:mstar:w1"), { timeout: 10000 });

  await app.press("id:canvas-pet-bubble");
  await app.waitUntil(() => app.texts().includes("pet:open"), { timeout: 10000 });

  await app.press("id:toggle-narrow");
  await app.waitUntil(() => !app.shows("id:canvas-hint"), { timeout: 10000 });
});

test("ListFallbackView renders pending L2 jump, all factories/lanes/workers, and row actions", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.press("id:mode-list");
  await app.waitUntil(() => app.shows("id:list-fallback-table"), { timeout: 10000 });

  expect(app.shows("id:list-pending-l2")).toBe(true);
  expect(app.shows("id:list-jump-l2-alarm-1")).toBe(true);
  expect(app.shows("id:list-row-mstar:o1")).toBe(true);
  expect(app.shows("id:list-row-mstar:o2")).toBe(true);
  expect(app.shows("id:list-row-mstar:w1")).toBe(true);
  expect(app.shows("id:list-row-docs:o1")).toBe(true);

  const body = app.texts().join("\n");
  expect(body).toContain("列表视图");
  for (const col of ["事项", "所在位置", "分工", "状态", "真实已耗时", "操作"]) {
    expect(body).toContain(col);
  }
  expect(body).not.toContain("底层地址");
  expect(body).toContain("跨引擎");
  for (const banned of FORBIDDEN_COPY) {
    expect(body).not.toContain(banned);
  }

  await app.press("id:toggle-detail-mode");
  await app.waitUntil(() => app.texts().includes("底层地址"), { timeout: 10000 });
  expect(app.texts()).toContain("分支");
  expect(app.texts().join("\n")).toContain("t201");

  await app.press("id:list-jump-l2-alarm-1");
  await app.waitUntil(() => app.texts().includes("list-jump:alarm-1"), { timeout: 10000 });

  await app.press("id:list-inspect-mstar:w1");
  await app.waitUntil(() => app.texts().includes("list-inspect:brief:mstar:w1"), { timeout: 10000 });

  await app.press("id:list-takeover-mstar:o1");
  await app.waitUntil(() => app.texts().includes("list-takeover:t201:mstar:mstar:o1"), { timeout: 10000 });

  await app.press("id:list-mind-docs:o1");
  await app.waitUntil(() => app.texts().includes("list-inspect:mind:mind:docs"), { timeout: 10000 });
});

test("CanvasStage renders OpenUI dynamic surfaces in DynamicSurfaceSlot with 0-Token Live-Ref updates and pin/dismiss", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.press("id:mode-canvas-openui");
  await app.waitUntil(() => app.shows("id:dynamic-surface-slot"), { timeout: 15000 });

  expect(app.shows("id:openui-board-surf-canvas-1")).toBe(true);
  expect(app.shows("id:factory-cluster-mstar")).toBe(true);
  const initialBody = app.texts().join("\n");
  expect(initialBody).toContain("画布集成看板");
  expect(initialBody).toContain("rev 7");
  expect(initialBody).toContain("Live-Ref · 0 Token");
  for (const banned of FORBIDDEN_COPY) {
    expect(initialBody).not.toContain(banned);
  }

  // 0-Token Live-Ref refresh updates Mindcore rev inside the projected board.
  await app.press("id:bump-mind-rev");
  await app.waitUntil(() => app.texts().join("\n").includes("rev 14"), { timeout: 10000 });

  // Safe action and header pin/dismiss callbacks route cleanly through CanvasStage.
  await app.press("id:openui-action-inspect_mind-0");
  await app.waitUntil(() => app.texts().includes("openui:ActionBar:inspect_mind"), {
    timeout: 10000,
  });

  await app.press("id:openui-pin-surf-canvas-1");
  await app.waitUntil(() => app.texts().includes("pin:surf-canvas-1:true"), {
    timeout: 10000,
  });
  expect(app.shows("id:openui-pinned-badge-surf-canvas-1")).toBe(true);

  await app.press("id:openui-dismiss-surf-canvas-1");
  await app.waitUntil(() => !app.shows("id:dynamic-surface-slot"), { timeout: 10000 });
  expect(app.texts()).toContain("dismiss:surf-canvas-1");
});
