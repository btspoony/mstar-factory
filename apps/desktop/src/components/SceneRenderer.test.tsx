import { expect, open, test } from "nsh/test";
import type { App, LayoutTreeNode } from "nsh/test";
import type { SceneRenderer } from "./SceneRenderer";
import {
  SCENE_RENDERERS,
  actorDisplayTitle,
  canvasFocusLinkSet,
  canvasTopologySpecs,
  clampDashboardZoom,
  formatCanvasTaskElapsed,
  isCrossEnginePair,
  orderedSceneZones,
  registerSceneRenderer,
  sceneRendererById,
  visibleZoneExternalActors,
  zoneMemory,
} from "./SceneRenderer";
import type { FactorySceneIR, SceneActorIR, SceneMemoryIR } from "./scene-ir-contract";
import {
  CORRIDOR_CORNER_RADIUS,
  PORT_SPREAD_MAX,
  PORT_SPREAD_MIN,
  SAFE_MARGIN,
  chooseFacingPorts,
  expandRect,
  pathIntersectsRect,
  placeRouteLabel,
  pointAt,
  rectsOverlap,
  routeOrthogonalBus,
  routeSmoothArc,
  spreadSidePorts,
  tangentAngleAt,
  tangentAt,
} from "./canvas-routing";
import type { Point, Rect, RouteGeometry } from "./canvas-routing";
import theme from "../../theme.json";

const ENTRY = "./SceneRenderer.test-entry.tsx";
const DESKTOP = { platform: "macos", width: 1440, height: 960 } as const;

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

const BOSS_COPY_REQUIRED = [
  "本机电脑",
  "工作室 Mini",
  "云端主机",
  "总管",
  "开发",
  "核验",
  "专项",
  "进行中",
  "等你拿主意",
  "卡住了",
  "已完成",
  "你正在亲自处理",
  "项目偏好与经验",
] as const;

const SHARED_TITLES = [
  "首页视觉方向打磨",
  "移动端配色核对",
  "夜间巡检报告复核",
  "接口文档专项整理",
  "图标资源归档",
] as const;

const hex8 = (hex: string) => (hex.length === 7 ? `${hex}ff` : hex);

const EMPTY_SUMMARY = {
  activeFactories: 0, runningActors: 0, externalActors: 0, pendingDecisions: 0,
  takingOverActors: 0, blockedActors: 0, filteredNoiseCount: 0,
} as const;

function buildActor(id: string, overrides: Partial<SceneActorIR> = {}): SceneActorIR {
  return {
    id, address: `local/${id}`, machineId: "local", kind: "managed_orche", role: "orche",
    title: id, statusSummary: "", state: "working", takingOver: false,
    createdMs: null, updatedMs: null, hasMStarView: false, ...overrides,
  };
}

function expectUnclippedVisualColumns(app: App) {
  const vp = app.layout("id:scene-canvas-viewport");
  const world = app.layout("id:scene-canvas-world");
  expect(vp).not.toBeNull();
  expect(world).not.toBeNull();
  const match = /zoom (\d+)%; pan (-?\d+),(-?\d+)/.exec(app.accessibility("id:scene-canvas-viewport")?.value ?? "");
  expect(match).not.toBeNull();
  const z = Number(match![1]) / 100;
  const px = Number(match![2]);
  const rightOf = (node: { readonly x: number; readonly width: number }) =>
    px + (node.x - world!.x + node.width) * z;
  for (const id of ["id:scene-remote-col", "id:scene-zone-local-mini", "id:scene-zone-gcp-vps"]) {
    const node = app.layout(id);
    expect(node).not.toBeNull();
    expect(rightOf(node!)).toBeLessThanOrEqual(vp!.width + 0.5);
  }
}

function findLayoutNode(nodes: readonly LayoutTreeNode[], testID: string): LayoutTreeNode | null {
  for (const node of nodes) {
    if (node.testID === testID) return node;
    const nested = findLayoutNode(node.children, testID);
    if (nested !== null) return nested;
  }
  return null;
}

test("scene renderer registry exposes both themes and supports extensible registration", () => {
  expect(SCENE_RENDERERS.length).toBe(2);
  expect(SCENE_RENDERERS.map((item) => item.id)).toEqual(["factory-soft-dashboard", "plain-list"]);
  expect(SCENE_RENDERERS.map((item) => item.label)).toEqual(["全局看板", "列表视图"]);
  expect(sceneRendererById("factory-soft-dashboard").id).toBe("factory-soft-dashboard");
  expect(sceneRendererById("plain-list").id).toBe("plain-list");
  expect(typeof sceneRendererById("factory-soft-dashboard").render).toBe("function");

  const extraTheme: SceneRenderer = {
    id: "phase2-pixel-house",
    label: "像素小屋",
    render: () => null,
  };
  const unregister = registerSceneRenderer(extraTheme);
  try {
    expect(SCENE_RENDERERS).toContain(extraTheme);
    expect(SCENE_RENDERERS.length).toBe(3);
    expect(sceneRendererById("phase2-pixel-house")).toBe(extraTheme);
  } finally {
    unregister();
  }
  expect(SCENE_RENDERERS.length).toBe(2);
  expect(SCENE_RENDERERS.map((item) => item.id)).toEqual(["factory-soft-dashboard", "plain-list"]);
});

test("factory-soft-dashboard renders the p2 spatial Canvas structure without View 1 list dumps", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 15000 });
  await app.waitUntil(() => (app.accessibility("id:scene-topology-edges-local")?.value ?? "").includes("mem:local>actor:a-orche"), { timeout: 10000 });
  await app.waitUntil(() => (app.accessibility("id:scene-cross-zone-edges")?.value ?? "").includes("actor:a-orche>actor:a-done"), { timeout: 10000 });

  // Floating HUD: top-left location filter capsule, no old flat toolbar.
  expect(app.count("id:scene-canvas-toolbar")).toBe(0);
  expect(app.shows("id:scene-loc-filters")).toBe(true);
  expect(app.texts("id:scene-loc-filter-all")).toContain("全部 (3)");
  expect(app.texts("id:scene-loc-filter-local")).toContain("本机电脑");
  expect(app.texts("id:scene-loc-filter-local-mini")).toContain("工作室 Mini");
  expect(app.texts("id:scene-loc-filter-gcp-vps")).toContain("云端主机");
  expect(app.accessibility("id:scene-loc-filter-all")?.selected).toBe(true);
  for (const id of ["scene-zoom-out", "scene-zoom-in", "scene-fit-canvas", "scene-reset-canvas"]) {
    expect(app.shows(`id:${id}`)).toBe(true);
  }

  // Initial auto-fit scales and centers the two-column world to the measured viewport.
  const vpBox = app.layout("id:scene-canvas-viewport");
  expect(vpBox).not.toBeNull();
  const initFitScale = Math.min(1.02, Math.max(0.55, Math.min((vpBox!.width - 30) / 1100, (vpBox!.height - 36) / 620)));
  const initFitZoom = Math.min(1.6, Math.max(0.45, Math.round(initFitScale * 100) / 100));
  await app.waitUntil(() => app.texts("id:scene-zoom-readout").join("").includes(`${Math.round(initFitZoom * 100)}%`), { timeout: 10000 });

  // Dot-grid Canvas background and transform world.
  const gridBox = app.layout("id:scene-canvas-dot-grid");
  expect(gridBox).not.toBeNull();
  expect(gridBox!.width).toBeGreaterThan(1000);
  expect(gridBox!.height).toBeGreaterThan(400);

  // Two-column primary-zone + remote-col layout and 2-column worker sub-grid.
  const primaryCol = app.layout("id:scene-primary-col");
  const remoteCol = app.layout("id:scene-remote-col");
  expect(primaryCol).not.toBeNull();
  expect(remoteCol).not.toBeNull();
  expect(remoteCol!.x).toBeGreaterThan(primaryCol!.x);
  expect(Math.abs(remoteCol!.y - primaryCol!.y)).toBeLessThan(2);
  expectUnclippedVisualColumns(app);

  expect(app.shows("id:scene-sub-grid-local")).toBe(true);
  expect(app.shows("id:scene-external-section-gcp-vps")).toBe(true);
  expect(app.count("id:scene-external-toggle-gcp-vps")).toBe(0);
  const workerA = app.layout("id:scene-actor-a-worker");
  const workerB = app.layout("id:scene-actor-a-blocked");
  expect(workerA).not.toBeNull();
  expect(workerB).not.toBeNull();
  expect(workerB!.x).toBeGreaterThan(workerA!.x);
  expect(Math.abs(workerB!.y - workerA!.y)).toBeLessThan(2);

  // Per-zone top Memory cards bound from factory/hub memories.
  for (const id of ["scene-memory-f-1", "scene-memory-f-2", "scene-memory-hub-gcp-vps"]) {
    expect(app.shows(`id:${id}`)).toBe(true);
  }
  expect(app.texts().filter((text) => text === "项目偏好与经验")).toHaveLength(3);

  // Per-zone native Canvas bezier edges live inside each zone above background/below cards.
  const edgeBox = app.layout("id:scene-topology-edges-local");
  expect(edgeBox).not.toBeNull();
  expect(edgeBox!.width).toBeGreaterThan(300);
  expect(edgeBox!.height).toBeGreaterThan(200);
  const edgeSummary = app.accessibility("id:scene-topology-edges-local")?.value ?? "";
  expect(edgeSummary).toContain("mem:local>actor:a-orche(s)");
  expect(edgeSummary).toContain("actor:a-orche>actor:a-worker(d)");
  expect(edgeSummary).toContain("actor:a-orche>actor:a-blocked(s)");
  expect(app.accessibility("id:scene-topology-edges-gcp-vps")?.value ?? "").toContain("mem:gcp-vps>actor:a-taking(d)");

  const zoneNode = findLayoutNode(app.layoutTree(), "scene-zone-local");
  expect(zoneNode).not.toBeNull();
  const localEdgeIdx = zoneNode!.children.findIndex((node) => node.testID === "scene-topology-edges-local");
  const localContentIdx = zoneNode!.children.findIndex((node) => node.testID === "scene-zone-content-local");
  expect(localEdgeIdx).toBeGreaterThanOrEqual(0);
  expect(localContentIdx).toBeGreaterThan(localEdgeIdx);

  // Clean p2 task cards: no inline action buttons; whole card is the select button.
  expect(app.texts()).toContain("⏸ 已暂停自动推进，等你处理完再交还给团队");
  expect(app.shows("id:scene-actor-takeover-banner-a-taking")).toBe(true);
  expect(app.shows("id:scene-actor-takeover-banner-a-orche")).toBe(false);
  expect(app.shows("id:scene-actor-select-a-taking")).toBe(true);
  expect(app.texts()).toContain("查看详情 ▸");
  expect(app.texts()).toContain("已进行 2 分钟");
  expect(app.texts()).toContain("耗时 3 分钟");

  const externalStyle = app.viewStyle("id:scene-actor-select-a-taking");
  expect(externalStyle?.borderColors?.[0]?.toLowerCase()).toBe(
    hex8(theme.cssVars.dark["edge-strong"]).toLowerCase(),
  );
  const managedStyle = app.viewStyle("id:scene-actor-select-a-orche");
  expect(managedStyle?.borderColors?.[0]?.toLowerCase()).toBe(
    hex8(theme.cssVars.dark.edge).toLowerCase(),
  );

  const crossSummary = app.accessibility("id:scene-cross-zone-edges")?.value ?? "";
  expect(crossSummary).toContain("actor:a-orche>actor:a-done(s)");

  // Default-on interactive Mini-map at bottom-left (198x110 Canvas inside glass card).
  const mmHudBox = app.layout("id:scene-minimap-hud");
  const mmBox = app.layout("id:scene-minimap");
  const mmCanvasBox = app.layout("id:scene-minimap-canvas");
  expect(mmHudBox).not.toBeNull();
  expect(mmBox).not.toBeNull();
  expect(mmCanvasBox).not.toBeNull();
  expect(mmCanvasBox!.width).toBeCloseTo(198, 0);
  expect(mmCanvasBox!.height).toBeCloseTo(110, 0);
  expect(Math.abs(mmHudBox!.x - (vpBox!.x + 14))).toBeLessThan(2);
  expect(app.count("id:scene-minimap-restore")).toBe(0);

  // Recessed zone plates: primary and remote use distinct neutral zone tokens.
  expect(app.viewStyle("id:scene-zone-local")?.backgroundColor).toBeTruthy();
  expect(app.viewStyle("id:scene-zone-local")?.backgroundColor).not.toBe(
    app.viewStyle("id:scene-zone-gcp-vps")?.backgroundColor,
  );

  const legendBox = app.layout("id:scene-status-legend");
  expect(legendBox).not.toBeNull();
  expect(legendBox!.y).toBeGreaterThan(vpBox!.y + vpBox!.height / 2);
  expect(legendBox!.x + legendBox!.width).toBeLessThanOrEqual(vpBox!.x + vpBox!.width + 1);
  expect(legendBox!.x).toBeGreaterThan(mmHudBox!.x + 198);
  const legendText = app.texts("id:scene-status-legend").join(" ");
  for (const label of ["进行中", "等你决定", "亲自处理", "外部会话"]) {
    expect(legendText).toContain(label);
  }

  // View 1 has no SummaryCard, bottom MemoryCard/DecisionCard list sections, or decision title dump.
  expect(app.count("id:scene-summary-card")).toBe(0);
  expect(app.count("id:scene-decision-section")).toBe(0);
  expect(app.count("id:scene-memory-section")).toBe(0);
  const body = app.texts().join("\n");
  expect(body).not.toContain("此刻全局速览");
  expect(body).not.toContain("首页主色调选暖色还是冷色？");
  for (const inlineId of [
    "scene-decision-jump-d-1",
    "scene-decision-select-d-1",
    "scene-decision-preview-d-1",
    "scene-actor-preview-a-orche",
    "scene-actor-takeover-a-worker",
    "scene-actor-handback-a-taking",
  ]) {
    expect(app.count(`id:${inlineId}`)).toBe(0);
  }
});

test("location capsule and zoom/fit/reset/wheel update transform and onZoomChange", async () => {
  expect(clampDashboardZoom(0.1)).toBe(0.45);
  expect(clampDashboardZoom(5)).toBe(1.6);
  expect(clampDashboardZoom(Number.NaN)).toBe(1);

  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 15000 });
  await app.waitUntil(() => (app.layout("id:scene-remote-col")?.width ?? 0) > 0, { timeout: 10000 });

  await app.press("id:scene-loc-filter-local-mini");
  expect(app.accessibility("id:scene-loc-filter-local-mini")?.selected).toBe(true);
  expect(app.viewStyle("id:scene-zone-local-mini")?.opacity).toBeCloseTo(1, 5);
  expect(app.viewStyle("id:scene-zone-local")?.effectiveOpacity).toBeCloseTo(0.22, 5);
  expect(app.viewStyle("id:scene-zone-gcp-vps")?.effectiveOpacity).toBeCloseTo(0.22, 5);
  await app.press("id:scene-loc-filter-all");
  expect(app.viewStyle("id:scene-zone-local")?.opacity).toBeCloseTo(1, 5);

  // Auto-fit keeps both columns visually unclipped when canvas width shrinks to dock-open size (~1030px).
  await app.setViewport(1030, 960);
  await app.waitUntil(() => app.accessibility("id:scene-canvas-viewport")?.value?.includes("zoom 91%") === true, { timeout: 5000 });
  expect(app.accessibility("id:scene-zones-grid")?.label).toBe("空间分区 双列");
  expectUnclippedVisualColumns(app);
  await app.press("id:scene-reset-canvas");
  expect(app.texts("id:scene-zoom-readout")).toContain("100%");
  await app.press("id:scene-zoom-in");
  expect(app.texts("id:scene-zoom-readout")).toContain("112%");
  await app.press("id:scene-zoom-out");
  expect(app.texts("id:scene-zoom-readout")).toContain("100%");

  await app.press("id:scene-reset-canvas");
  expect(app.texts("id:scene-zoom-readout")).toContain("100%");
  expect(app.accessibility("id:scene-canvas-viewport")?.value).toBe("zoom 100%; pan 16,16");

  await app.drag("id:scene-canvas-viewport", { x: 70, y: 45 });
  await app.waitUntil(() => app.accessibility("id:scene-canvas-viewport")?.value !== "zoom 100%; pan 16,16", { timeout: 5000 });
  const pannedValue = app.accessibility("id:scene-canvas-viewport")?.value ?? "";
  expect(pannedValue).toContain("pan ");
  expect(pannedValue).not.toContain("pan 16,16");

  await app.press("id:scene-fit-canvas");
  const vpLayout = app.layout("id:scene-canvas-viewport")!;
  const fitScale = Math.min(1.02, Math.max(0.55, Math.min((vpLayout.width - 30) / 1100, (vpLayout.height - 36) / 620)));
  const fitZoom = Math.min(1.6, Math.max(0.45, Math.round(fitScale * 100) / 100));
  const fitPan = {
    x: Math.max(8, Math.round((vpLayout.width - 1100 * fitZoom) / 2)),
    y: Math.max(8, Math.round((vpLayout.height - 620 * fitZoom) / 2)),
  };
  await app.waitUntil(() => app.accessibility("id:scene-canvas-viewport")?.value === `zoom ${Math.round(fitZoom * 100)}%; pan ${fitPan.x},${fitPan.y}`, { timeout: 5000 });

  await app.press("id:scene-reset-canvas");
  await app.wheel("id:scene-canvas-viewport", { y: -100 });
  await app.waitUntil(() => app.texts("id:scene-zoom-readout").includes("109%"), { timeout: 5000 });

  // onZoomChange callback reaches caller actions for buttons/wheel/reset.
  const zoomLog = app.texts("id:action-log").join("\n");
  expect(zoomLog).toContain("zoom:112");
  expect(zoomLog).toContain("zoom:109");
  expect(zoomLog).toContain("zoom:100");
});

test("Mini-map collapse/restore/jump and hover/selected focus dim update Canvas", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 15000 });
  await app.waitUntil(() => (app.layout("id:scene-remote-col")?.width ?? 0) > 0, { timeout: 10000 });

  // Mini-map collapse / restore and click-to-jump pan.
  await app.press("id:scene-minimap-collapse");
  expect(app.count("id:scene-minimap")).toBe(0);
  expect(app.shows("id:scene-minimap-restore")).toBe(true);
  expect(app.texts("id:scene-minimap-restore")).toContain("缩略图");
  await app.press("id:scene-minimap-restore");
  expect(app.shows("id:scene-minimap")).toBe(true);
  expect(app.layout("id:scene-minimap-canvas")?.width).toBeCloseTo(198, 0);
  expect(app.layout("id:scene-minimap-canvas")?.height).toBeCloseTo(110, 0);

  await app.press("id:scene-reset-canvas");
  await app.press("id:scene-minimap-interactive", { position: { x: 150, y: 25 } });
  await app.waitUntil(() => app.accessibility("id:scene-canvas-viewport")?.value === "zoom 100%; pan -128,296", { timeout: 5000 });
  await app.press("id:scene-reset-canvas");
  await app.waitUntil(() => app.accessibility("id:scene-canvas-viewport")?.value === "zoom 100%; pan 16,16", { timeout: 5000 });

  // Hover focus dims siblings/unrelated nodes (~0.25) while keeping upstream parent bright.
  await app.hover("id:scene-zoom-in");
  await app.hover("id:scene-actor-select-a-worker");
  await app.waitUntil(() => (app.viewStyle("id:scene-actor-a-verify")?.effectiveOpacity ?? 1) < 0.5, { timeout: 5000 });
  expect(app.viewStyle("id:scene-actor-a-worker")?.effectiveOpacity).toBeCloseTo(1, 5);
  expect(app.viewStyle("id:scene-actor-a-orche")?.effectiveOpacity).toBeCloseTo(1, 5);
  expect(app.viewStyle("id:scene-actor-a-verify")?.effectiveOpacity).toBeCloseTo(0.25, 5);
  expect(app.viewStyle("id:scene-actor-a-blocked")?.effectiveOpacity).toBeCloseTo(0.25, 5);
  expect(app.viewStyle("id:scene-actor-a-taking")?.effectiveOpacity).toBeCloseTo(0.25, 5);

  await app.hover("id:scene-zoom-in");
  await app.waitUntil(() => Math.abs((app.viewStyle("id:scene-actor-a-verify")?.effectiveOpacity ?? 0) - 1) < 0.001, { timeout: 5000 });

  // Selected card focus: accent border and linked-only dim.
  await app.press("id:scene-actor-select-a-verify");
  await app.waitUntil(() => (app.viewStyle("id:scene-actor-a-worker")?.effectiveOpacity ?? 1) < 0.5, { timeout: 5000 });
  expect(app.viewStyle("id:scene-actor-a-verify")?.effectiveOpacity).toBeCloseTo(1, 5);
  expect(app.viewStyle("id:scene-actor-a-orche")?.effectiveOpacity).toBeCloseTo(1, 5);
  expect(app.viewStyle("id:scene-actor-select-a-verify")?.borderColors?.[0]?.toLowerCase()).toBe(
    hex8(theme.cssVars.dark.accent).toLowerCase(),
  );
});

test("p2 zones collapse to a single column below 900px measured viewport width", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 15000 });
  await app.waitUntil(() => app.accessibility("id:scene-zones-grid")?.label === "空间分区 双列", { timeout: 10000 });

  await app.setViewport(860, 960);
  await app.waitUntil(() => app.accessibility("id:scene-zones-grid")?.label === "空间分区 单列", { timeout: 10000 });
  const primaryCol = app.layout("id:scene-primary-col");
  const remoteCol = app.layout("id:scene-remote-col");
  expect(primaryCol).not.toBeNull();
  expect(remoteCol).not.toBeNull();
  expect(remoteCol!.y).toBeGreaterThan(primaryCol!.y + primaryCol!.height - 1);
  expect(Math.abs(remoteCol!.x - primaryCol!.x)).toBeLessThan(5);

  await app.setViewport(1440, 960);
  await app.waitUntil(() => app.accessibility("id:scene-zones-grid")?.label === "空间分区 双列", { timeout: 10000 });
});

test("both SceneRenderer themes render Layer 1 boss copy without jargon or fake metrics", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 15000 });

  for (const rendererId of ["factory-soft-dashboard", "plain-list"] as const) {
    if (rendererId === "plain-list") {
      await app.press("id:btn-theme-list");
      await app.waitUntil(() => app.shows("id:scene-plain-table"), { timeout: 10000 });
      expect(app.shows("id:scene-dashboard")).toBe(false);
      expect(app.shows("id:scene-plain-expert-col")).toBe(false);
      const headers = app.texts().join("\n");
      for (const column of ["事项", "所在位置", "分工", "状态", "真实已耗时", "操作"]) {
        expect(headers).toContain(column);
      }
      expect(headers).toContain("02:05");
    } else {
      expect(app.shows("id:scene-plain-table")).toBe(false);
      expect(app.texts().join("\n")).toContain("已进行 2 分钟");
    }

    const body = app.texts().join("\n");
    for (const required of BOSS_COPY_REQUIRED) {
      expect(body).toContain(required);
    }
    for (const shared of SHARED_TITLES) {
      expect(body).toContain(shared);
    }
    if (rendererId === "plain-list") {
      expect(body).toContain("此刻全局速览");
      expect(body).toContain("首页主色调选暖色还是冷色？");
      expect(body).toContain("已记住 8 条偏好 · 2 条新经验等你点头");
      for (const actionLabel of ["打开在线预览", "我来亲自接手", "交还给团队"]) {
        expect(body).toContain(actionLabel);
      }
    } else {
      expect(body).toContain("2 条待确认");
      expect(body).toContain("已同步");
      for (const removedAction of ["打开在线预览", "我来亲自接手", "交还给团队"]) {
        expect(app.texts()).not.toContain(removedAction);
      }
    }
    for (const banned of LAYER1_BANNED) {
      expect(body).not.toContain(banned);
    }
    if (rendererId === "plain-list") {
      expect(body).not.toContain("%");
    }
    expect(body).not.toContain("ETA");
  }
});

test("detailMode toggles Layer 1 and Layer 2 expert fields in both themes", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 15000 });

  for (const themeMode of ["dashboard", "list"] as const) {
    if (themeMode === "list") {
      await app.press("id:btn-theme-list");
      await app.waitUntil(() => app.shows("id:scene-plain-table"), { timeout: 10000 });
    } else {
      await app.press("id:btn-theme-dashboard");
      await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 10000 });
    }

    await app.press("id:btn-detail-mode");
    await app.waitUntil(() => app.texts().join("\n").includes("Mindcore 0.2.0"), { timeout: 10000 });
    const expertBody = app.texts().join("\n");
    const sharedExpert = [
      "local",
      "local-mini",
      "100.108.6.56",
      "gcp-vps",
      "mstar.tailnet.ts.net",
      "local/hc-orche-1",
      "feat/home-visual",
      "default-high",
      "claude-sonnet-4",
      "rev 12",
      "capture",
      "bundleId",
      "prRef",
      "bundle-778",
      "PR-42",
    ];
    let dashboardExpertFont: string | null | undefined;
    for (const expected of sharedExpert) {
      expect(expertBody).toContain(expected);
    }
    if (themeMode === "list") {
      for (const expected of ["底层地址", "分支", "OpenUI", "0 Token", "0.6E", "PetCue", "rev 3", "bundle-dec-9", "PR-99", "pm"]) {
        expect(expertBody).toContain(expected);
      }
      expect(app.shows("id:scene-plain-expert-col")).toBe(true);
    } else {
      expect(app.shows("id:scene-actor-expert-a-orche")).toBe(true);
      expect(app.shows("id:scene-zone-expert-local")).toBe(true);
      expect(expertBody).toContain("pm");
      expect(expertBody).toContain("已进行 00:02:05");
      dashboardExpertFont = app.spanStyle("text:已进行 00:02:05").fontFamily ?? null;
      expect(dashboardExpertFont).toBeTruthy();
    }

    await app.press("id:btn-detail-mode");
    await app.waitUntil(() => !app.texts().join("\n").includes("Mindcore 0.2.0"), { timeout: 10000 });
    const collapsedBody = app.texts().join("\n");
    for (const expertOnly of ["Mindcore 0.2.0", "OpenUI", "bundleId", "prRef", "PetCue:", "0 Token", "feat/home-visual", "claude-sonnet-4"]) {
      expect(collapsedBody).not.toContain(expertOnly);
    }
    for (const banned of LAYER1_BANNED) {
      expect(collapsedBody).not.toContain(banned);
    }
    if (themeMode === "dashboard") {
      expect(collapsedBody).toContain("已进行 2 分钟");
      expect(app.spanStyle("text:已进行 2 分钟").fontFamily ?? null).not.toEqual(dashboardExpertFont);
    }
  }
});

test("actorDisplayTitle falls back to boss role labels in Layer 1 without raw hc addresses", () => {
  const base = buildActor("a-1", {
    address: "hc-addr-1", kind: "managed_subagent", role: "pm", title: "hc-addr-1",
  });
  expect(actorDisplayTitle({ ...base, title: "看板主线" }, false)).toBe("看板主线");
  expect(actorDisplayTitle(base, false)).toBe("开发");
  expect(actorDisplayTitle({ ...base, title: "  " }, false)).toBe("开发");
  expect(actorDisplayTitle({ ...base, role: "drt" }, false)).toBe("专项");
  expect(actorDisplayTitle({ ...base, role: "external", kind: "external_hc" }, false)).toBe("hc-addr-1");
  expect(actorDisplayTitle(base, true)).toBe("hc-addr-1");
});

test("actorDisplayTitle hides raw mf ids on managed_orche Layer 1 and uses external session names", () => {
  const base = buildActor("o-1", {
    address: "local/mf-79f212aceb66ea21", factoryId: "f-gamma", title: "mf-79f212aceb66ea21",
  });
  expect(actorDisplayTitle(base, false, "Gamma 产线")).toBe("Gamma 产线");
  expect(actorDisplayTitle(base, false)).not.toContain("mf-79f212aceb66ea21");
  expect(actorDisplayTitle(base, false)).toBe("总管");
  expect(actorDisplayTitle({ ...base, repoDisplayName: "gamma-repo" }, false)).toBe("gamma-repo 产线");
  expect(actorDisplayTitle(base, true, "Gamma 产线")).toBe("mf-79f212aceb66ea21");
  expect(actorDisplayTitle({ ...base, title: "首页视觉方向打磨" }, false, "Gamma 产线")).toBe("首页视觉方向打磨");

  const extBase: SceneActorIR = {
    ...base, kind: "external_hc", role: "external",
    title: "外部协作", address: "external:local:ext-term-42",
  };
  expect(actorDisplayTitle(extBase, false)).toBe("ext-term-42");
  expect(actorDisplayTitle({ ...extBase, address: "local/mf-session-9" }, false)).toBe("mf-session-9");
  expect(actorDisplayTitle({ ...extBase, title: "夜间巡检报告复核" }, false)).toBe("夜间巡检报告复核");
});

test("canvasTopologySpecs never draws orche-to-external starburst edges or external chains", () => {
  const makeActor = (id: string, kind: SceneActorIR["kind"], parentId?: string): SceneActorIR => ({
    id, address: `local/${id}`, machineId: "local", kind,
    role: kind === "managed_orche" ? "orche" : kind === "external_hc" ? "external" : "pm",
    title: id, statusSummary: "", state: "working", takingOver: false,
    createdMs: null, updatedMs: null, engineProfile: "OMP", hasMStarView: false,
    ...(parentId !== undefined ? { parentId } : {}),
  });
  const externals = Array.from({ length: 20 }, (_, i) => makeActor(`ext-${i}`, "external_hc", "o-1"));
  const ir: FactorySceneIR = {
    schemaVersion: 1, generatedAtMs: 1000,
    machines: [
      { id: "local", ownerLabel: "本机电脑", rawName: "local", kind: "local", status: "connected" },
      { id: "remote-ext", ownerLabel: "远程外部机", rawName: "remote-ext", kind: "lan", status: "connected" },
    ],
    factories: [{ id: "f-1", name: "Gamma 产线", activeActorCount: 1, pendingDecisionCount: 0, takingOverCount: 0 }],
    actors: [
      makeActor("o-1", "managed_orche"), makeActor("w-1", "managed_subagent", "o-1"),
      ...externals,
      { ...makeActor("re-1", "external_hc"), machineId: "remote-ext" },
      { ...makeActor("re-2", "external_hc"), machineId: "remote-ext" },
    ],
    decisions: [],
    memories: [{ scope: "hub", label: "hub", rev: 1, rememberedCount: 1, pendingCount: 0, notes: [], candidates: [], liveConnected: true }],
    summary: { ...EMPTY_SUMMARY, activeFactories: 1, runningActors: 3, externalActors: 22 },
  };
  const specs = canvasTopologySpecs(ir);
  expect(specs.some((s) => s.fromKey === "actor:o-1" && s.toKey.startsWith("actor:ext-"))).toBe(false);
  expect(specs.filter((s) => s.zoneId === "local" && s.target.kind === "external_hc")).toHaveLength(0);
  expect(specs.some((s) => s.fromKey === "actor:o-1" && s.toKey === "actor:w-1")).toBe(true);
  // Non-orche external zones never chain external cards to other external cards.
  expect(specs.every((s) => s.fromKey.startsWith("mem:") || !s.target.kind || s.target.kind !== "external_hc")).toBe(true);
});

test("canvasTopologySpecs routes cross-machine parentId to global cross-zone wires without local fallback", () => {
  const base = buildActor("o-local", { address: "local/o", title: "本机总管", engineProfile: "OMP" });
  const ir: FactorySceneIR = {
    schemaVersion: 1, generatedAtMs: 1000,
    machines: [
      { id: "local", ownerLabel: "本机电脑", rawName: "local", kind: "local", status: "connected" },
      { id: "mini", ownerLabel: "工作室 Mini", rawName: "local-mini", kind: "lan", status: "connected" },
    ],
    factories: [],
    actors: [
      base,
      { ...base, id: "o-mini", machineId: "mini", address: "mini/o" },
      { ...base, id: "w-remote", machineId: "mini", address: "mini/w", kind: "managed_subagent", role: "pm", parentId: "o-local", engineProfile: "Codex" },
    ],
    decisions: [], memories: [],
    summary: { ...EMPTY_SUMMARY, runningActors: 3 },
  };
  const specs = canvasTopologySpecs(ir);
  const cross = specs.find((s) => s.crossZone);
  expect(cross?.fromKey).toBe("actor:o-local");
  expect(cross?.toKey).toBe("actor:w-remote");
  expect(cross?.dashed).toBe(true);
  expect(specs.some((s) => !s.crossZone && s.toKey === "actor:w-remote")).toBe(false);

  const linkedChild = canvasFocusLinkSet(ir.actors, "w-remote");
  expect([...linkedChild].sort()).toEqual(["o-local", "w-remote"]);
  expect(canvasFocusLinkSet(ir.actors, null).size).toBe(0);
});

test("visibleZoneExternalActors slices top 3 until expanded", () => {
  const ext = Array.from({ length: 20 }, (_, i) => ({ id: `e-${i}` } as SceneActorIR));
  const collapsed = visibleZoneExternalActors(ext, false);
  expect(collapsed.visible.map((a) => a.id)).toEqual(["e-0", "e-1", "e-2"]);
  expect(collapsed.hiddenCount).toBe(17);
  expect(visibleZoneExternalActors(ext, true)).toEqual({ visible: ext, hiddenCount: 0 });
  expect(visibleZoneExternalActors(ext.slice(0, 3), false).hiddenCount).toBe(0);
});

test("orderedSceneZones unions actor machineIds and keeps local zone for location filter pills", () => {
  const baseActor = buildActor("a-local", { address: "local/a-1", title: "本机主线" });
  const ir: FactorySceneIR = {
    schemaVersion: 1, generatedAtMs: 1000,
    machines: [{ id: "gcp-vps", ownerLabel: "云端主机", rawName: "gcp-vps", kind: "tailscale", status: "connected" }],
    factories: [],
    actors: [baseActor, { ...baseActor, id: "a-cloud", machineId: "gcp-vps" }],
    decisions: [], memories: [],
    summary: { ...EMPTY_SUMMARY, runningActors: 2 },
  };
  const zones = orderedSceneZones(ir);
  expect(zones.map((z) => z.machine.id)).toEqual(["local", "gcp-vps"]);
  expect(zones[0].machine.ownerLabel).toBe("本机电脑");
});

test("switching away from dashboard with pending edge measure timer cleans up without errors", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 15000 });
  await app.press("id:btn-theme-list");
  await app.wait(60);
  expect(app.shows("id:scene-plain-table")).toBe(true);
  expect(app.shows("id:scene-dashboard")).toBe(false);
});

test("isCrossEnginePair marks cross-engine workers dashed and same-engine workers solid", () => {
  const base = buildActor("p-1", { address: "local/hc-1", title: "主线", engineProfile: "OMP" });
  expect(isCrossEnginePair(base, { ...base, id: "w-1", engineProfile: "Codex" })).toBe(true);
  expect(isCrossEnginePair(base, { ...base, id: "w-2", engineProfile: "OMP" })).toBe(false);
  expect(isCrossEnginePair(undefined, { ...base, id: "w-3", engineProfile: "Codex" })).toBe(false);
});

test("formatCanvasTaskElapsed renders strict p2 boss/expert clocks and honest unknown placeholder", () => {
  const base = { state: "working" as const, createdMs: 10_000 };
  expect(formatCanvasTaskElapsed(base, 135_000, false)).toBe("已进行 2 分钟");
  expect(formatCanvasTaskElapsed({ ...base, state: "done" }, 210_000, false)).toBe("耗时 3 分钟");
  expect(formatCanvasTaskElapsed(base, 10_000 + 5_400_000, false)).toBe("已进行 1 小时 30 分");
  expect(formatCanvasTaskElapsed(base, 10_000 + 45_000, false)).toBe("已进行 1 分钟");
  expect(formatCanvasTaskElapsed(base, 135_000, true)).toBe("已进行 00:02:05");
  expect(formatCanvasTaskElapsed({ ...base, state: "done" }, 210_000, true)).toBe("耗时 00:03:20");
  expect(formatCanvasTaskElapsed({ ...base, createdMs: null }, 135_000, false)).toBe("—");
  expect(formatCanvasTaskElapsed({ ...base, createdMs: null }, 135_000, true)).toBe("—");
  expect(formatCanvasTaskElapsed({ ...base, createdMs: 200_000 }, 135_000, false)).toBe("—");
});

test("zoneMemory binds factory memory first and falls back to hub memory including legacy factoryId hub", () => {
  const hubBase = {
    label: "hub", rev: 1, rememberedCount: 3, pendingCount: 1, notes: [], candidates: [], liveConnected: true,
  } as const;
  const hubLegacy: SceneMemoryIR = { ...hubBase, scope: "factory", factoryId: "hub" };
  const hubScoped: SceneMemoryIR = { ...hubBase, scope: "hub", factoryId: undefined };
  const f1Mem: SceneMemoryIR = { ...hubBase, scope: "factory", factoryId: "f-1", label: "f1", rev: 9 };
  const localActors = [{ factoryId: "f-1" } as SceneActorIR];

  expect(zoneMemory(localActors, [hubScoped, f1Mem])?.memory).toBe(f1Mem);
  expect(zoneMemory(localActors, [hubLegacy, f1Mem])?.memory).toBe(f1Mem);
  expect(zoneMemory(localActors, [hubLegacy])?.memory).toBe(hubLegacy);
  expect(zoneMemory(localActors, [hubScoped])?.memory).toBe(hubScoped);
});

test("SceneRenderer actions fire callbacks cleanly in both themes", async () => {
  for (const themeMode of ["dashboard", "list"] as const) {
    const app = await open(ENTRY, DESKTOP);
    await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 15000 });
    if (themeMode === "list") {
      await app.press("id:btn-theme-list");
      await app.waitUntil(() => app.shows("id:scene-plain-table"), { timeout: 10000 });
    }

    const steps: readonly [string, string][] =
      themeMode === "dashboard"
        ? [
            ["scene-actor-select-a-orche", "select-actor:a-orche"],
            ["scene-actor-select-a-worker", "select-actor:a-worker"],
            ["scene-actor-select-a-taking", "select-actor:a-taking"],
            ["scene-memory-select-f-1", "select-memory:f-1"],
          ]
        : [
            ["scene-actor-select-a-orche", "select-actor:a-orche"],
            ["scene-actor-takeover-a-worker", "takeover:a-worker"],
            ["scene-actor-handback-a-taking", "handback:a-taking"],
            ["scene-actor-preview-a-orche", "preview:http://127.0.0.1:4173/orche"],
            ["scene-decision-select-d-1", "select-decision:d-1"],
            ["scene-decision-jump-d-1", "jump-decision:d-1"],
            ["scene-decision-preview-d-1", "preview:http://127.0.0.1:4173/decision"],
            ["scene-memory-select-f-1", "select-memory:f-1"],
          ];
    for (const [buttonId, expectedEntry] of steps) {
      await app.press(`id:${buttonId}`);
      await app.waitUntil(() => app.texts().join("\n").includes(expectedEntry), { timeout: 10000 });
      expect(app.texts().join("\n")).toContain(expectedEntry);
    }
    if (themeMode === "dashboard") {
      const log = app.texts("id:action-log").join(" ");
      expect(log).not.toContain("takeover:");
      expect(log).not.toContain("handback:");
      expect(log).not.toContain("preview:");
      expect(log).not.toContain("jump-decision:");
    }
  }
});

test("an extra SceneRenderer can render the same IR without changing existing themes", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 15000 });
  await app.press("id:btn-custom-theme");
  await app.waitUntil(() => app.shows("id:scene-custom-theme"), { timeout: 10000 });
  expect(app.texts().join("\n")).toContain("自定义小屋看到 6 个事项与 1 件拍板");
  await app.press("id:custom-theme-pick");
  await app.waitUntil(() => app.texts().join("\n").includes("select-actor:a-orche"), { timeout: 10000 });
});

test("populated multi-machine p2 fixture renders deterministically and captures PNG on graphical targets", async () => {
  const app = await open(ENTRY, { ...DESKTOP, storage: { "mstar.p2.pureCapture": "1" } });
  await app.setViewport(1440, 960);
  await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 15000 });
  await app.waitUntil(() => (app.accessibility("id:scene-topology-edges-local")?.value ?? "").includes("actor:a-orche>actor:a-worker(d)"), { timeout: 10000 });

  // Structural probe: 3 machines, Memory cards, primary orche + 2-col workers, cross-engine
  // and external hc dashed, pending L2 action, TAKING_OVER banner, legend.
  expect(app.accessibility("id:scene-zones-grid")?.label).toBe("空间分区 双列");
  expectUnclippedVisualColumns(app);
  expect(app.count("id:scene-canvas-toolbar")).toBe(0);
  expect(app.texts("id:scene-loc-filter-all")).toContain("全部 (3)");
  for (const machineId of ["local", "local-mini", "gcp-vps"]) {
    expect(app.shows(`id:scene-zone-${machineId}`)).toBe(true);
  }
  expect(app.shows("id:scene-primary-col")).toBe(true);
  expect(app.shows("id:scene-remote-col")).toBe(true);
  for (const memoryId of ["scene-memory-f-1", "scene-memory-f-2", "scene-memory-hub-gcp-vps"]) {
    expect(app.shows(`id:${memoryId}`)).toBe(true);
  }
  expect(app.texts().filter((text) => text === "项目偏好与经验")).toHaveLength(3);

  // Primary managed orche above a 2-column sub-grid of workers (working/attention/done).
  expect(app.shows("id:scene-actor-a-orche")).toBe(true);
  expect(app.shows("id:scene-sub-grid-local")).toBe(true);
  const orcheBox = app.layout("id:scene-actor-a-orche")!;
  const workerABox = app.layout("id:scene-actor-a-worker")!;
  const workerBBox = app.layout("id:scene-actor-a-blocked")!;
  const doneWorkerBox = app.layout("id:scene-actor-a-verify")!;
  expect(workerABox.y).toBeGreaterThan(orcheBox.y + orcheBox.height - 1);
  expect(workerBBox.x).toBeGreaterThan(workerABox.x);
  expect(Math.abs(workerBBox.y - workerABox.y)).toBeLessThan(2);
  expect(doneWorkerBox.y).toBeGreaterThanOrEqual(workerABox.y + workerABox.height - 1);
  expect(app.texts("id:scene-actor-a-verify").join("\n")).toContain("已完成");

  // Cross-engine worker edge and external hc edge are dashed; same-engine managed stays solid.
  const localEdges = app.accessibility("id:scene-topology-edges-local")?.value ?? "";
  expect(localEdges).toContain("actor:a-orche>actor:a-blocked(s)");
  expect(localEdges).toContain("actor:a-orche>actor:a-verify(s)");
  expect(localEdges).toContain("actor:a-orche>actor:a-worker(d)");
  expect(app.accessibility("id:scene-topology-edges-gcp-vps")?.value ?? "").toContain("mem:gcp-vps>actor:a-taking(d)");

  // Per-zone layering: edge Canvas (zIndex 1) sits below zone content wrapper (zIndex 2),
  // while zone background stays on the parent zone View behind all children.
  const zoneLayout = findLayoutNode(app.layoutTree(), "scene-zone-local");
  expect(zoneLayout).not.toBeNull();
  const edgeIndex = zoneLayout!.children.findIndex((node) => node.testID === "scene-topology-edges-local");
  const contentIndex = zoneLayout!.children.findIndex((node) => node.testID === "scene-zone-content-local");
  expect(edgeIndex).toBeGreaterThanOrEqual(0);
  expect(contentIndex).toBeGreaterThan(edgeIndex);
  expect(app.viewStyle("id:scene-zone-local")?.backgroundColor).toBeTruthy();
  const remoteColBox = app.layout("id:scene-remote-col")!;
  const externalBox = app.layout("id:scene-actor-a-taking")!;
  expect(externalBox.x).toBeGreaterThanOrEqual(remoteColBox.x);
  expect(externalBox.x + externalBox.width).toBeLessThanOrEqual(remoteColBox.x + remoteColBox.width + 1);

  // Clean p2 cards: pending L2 via status pill, no inline buttons, TAKING_OVER banner, p2 elapsed.
  expect(app.count("id:scene-decision-jump-d-1")).toBe(0);
  expect(app.count("id:scene-actor-takeover-a-worker")).toBe(0);
  expect(app.count("id:scene-actor-handback-a-taking")).toBe(0);
  expect(app.count("id:scene-actor-preview-a-orche")).toBe(0);
  expect(app.texts().join("\n")).toContain("等你拿主意");
  expect(app.shows("id:scene-actor-takeover-banner-a-taking")).toBe(true);
  expect(app.texts("id:scene-actor-takeover-banner-a-taking").join("\n")).toContain("已暂停自动推进");
  expect(app.texts()).toContain("已进行 2 分钟");
  expect(app.shows("id:scene-status-legend")).toBe(true);
  expect(app.shows("id:scene-minimap")).toBe(true);
  expect(app.layout("id:scene-minimap-canvas")?.width).toBeCloseTo(198, 0);
  expect(app.layout("id:scene-minimap-canvas")?.height).toBeCloseTo(110, 0);
  expect(app.accessibility("id:scene-cross-zone-edges")?.value ?? "").toContain("actor:a-orche>actor:a-done(s)");

  const outPath = process.env["MSTAR_P2_PNG_PATH"] ?? ".nsh/test/p2-canvas.png";
  try {
    const bytes = await app.screenshot(outPath);
    expect(bytes.byteLength).toBeGreaterThan(1000);
    expect(Array.from(bytes.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
  } catch (error) {
    // Pure headless engines draw no pixels; --target macos --headless draws real PNGs.
    if (!String(error).includes("needs a real platform")) throw error;
  }
});

function labelRectAt(point: Point, width: number, height: number): Rect {
  return { x: point.x - width / 2, y: point.y - height / 2, width, height };
}

function angleDiff(a: number, b: number): number {
  let delta = (a - b) % (Math.PI * 2);
  if (delta > Math.PI) delta -= Math.PI * 2;
  if (delta < -Math.PI) delta += Math.PI * 2;
  return Math.abs(delta);
}

test("canvas-routing chooseFacingPorts picks facing edges and spreads same-side ports in the middle 55%", () => {
  const from = { x: 0, y: 100, width: 160, height: 100 };
  const rightPeer = { x: 420, y: 140, width: 160, height: 100 };
  const horizontal = chooseFacingPorts(from, rightPeer);
  expect(horizontal.fromSide).toBe("right");
  expect(horizontal.toSide).toBe("left");
  expect(horizontal.from.x).toBe(from.x + from.width);
  expect(horizontal.to.x).toBe(rightPeer.x);

  const belowPeer = { x: 30, y: 460, width: 160, height: 100 };
  const vertical = chooseFacingPorts(from, belowPeer);
  expect(vertical.fromSide).toBe("bottom");
  expect(vertical.toSide).toBe("top");

  // Four peers deliberately shuffled by vertical coordinate on the same right edge.
  const peers = [
    { x: 400, y: 420, width: 120, height: 80 },
    { x: 420, y: 60, width: 120, height: 80 },
    { x: 380, y: 680, width: 120, height: 80 },
    { x: 410, y: 240, width: 120, height: 80 },
  ];
  const ports = spreadSidePorts(from, "right", peers);
  const sortedByPeerY = ports
    .map((point, index) => ({ point, peerY: peers[index]!.y + peers[index]!.height / 2 }))
    .sort((a, b) => a.peerY - b.peerY)
    .map((entry) => entry.point.y);
  const bandTop = from.y + from.height * PORT_SPREAD_MIN;
  const bandBottom = from.y + from.height * PORT_SPREAD_MAX;
  expect(PORT_SPREAD_MAX - PORT_SPREAD_MIN).toBeCloseTo(0.55, 6);
  for (const point of ports) {
    expect(point.y).toBeGreaterThanOrEqual(bandTop);
    expect(point.y).toBeLessThanOrEqual(bandBottom);
    expect(Math.abs(point.x - (from.x + from.width))).toBeLessThan(1e-9);
  }
  for (let i = 1; i < sortedByPeerY.length; i += 1) {
    expect(sortedByPeerY[i]!).toBeGreaterThan(sortedByPeerY[i - 1]!);
  }
  for (let i = 0; i < ports.length; i += 1) {
    for (let j = i + 1; j < ports.length; j += 1) {
      expect(Math.hypot(ports[i]!.x - ports[j]!.x, ports[i]!.y - ports[j]!.y)).toBeGreaterThan(8);
    }
  }

  const slotted = chooseFacingPorts(from, rightPeer, {
    fromIndex: 1,
    fromCount: 4,
    toIndex: 2,
    toCount: 5,
  });
  expect(slotted.from.y).toBeGreaterThanOrEqual(bandTop);
  expect(slotted.from.y).toBeLessThanOrEqual(bandBottom);
});

test("canvas-routing routeSmoothArc routes crowded corridors with zero card penetration and 14px margin", () => {
  const fromRect = { x: 0, y: 200, width: 160, height: 100 };
  const toRect = { x: 920, y: 200, width: 160, height: 100 };
  // Staggered walls force an S-shaped detour through corridors while leaving wide gaps.
  const obstacleRects: Rect[] = [
    { x: 300, y: 20, width: 140, height: 250 },
    { x: 520, y: 270, width: 140, height: 260 },
    { x: 160, y: 10, width: 100, height: 120 },
    { x: 740, y: 20, width: 110, height: 140 },
  ];
  const route = routeSmoothArc({
    id: "arc-crowded",
    fromRect,
    toRect,
    kind: "cross_machine",
    otherNodes: obstacleRects.map((rect, index) => ({ id: `node-${index}`, rect })),
  });

  expect(route.kind).toBe("corridor");
  expect(route.length).toBeGreaterThan(toRect.x - (fromRect.x + fromRect.width));
  expect(route.d.startsWith("M ")).toBe(true);
  expect(Math.hypot(route.from.x - fromRect.x - fromRect.width, route.from.y - 250)).toBeLessThan(1e-6);
  expect(Math.hypot(route.to.x - toRect.x, route.to.y - 250)).toBeLessThan(1e-6);
  for (const card of obstacleRects) {
    expect(pathIntersectsRect(route, card)).toBe(false);
    expect(pathIntersectsRect(route, expandRect(card, SAFE_MARGIN))).toBe(false);
  }
  expect(CORRIDOR_CORNER_RADIUS).toBe(14);
  expect(SAFE_MARGIN).toBe(14);
});

test("canvas-routing placeRouteLabel defaults to t=0.5 and resolves collisions inside [0.36, 0.64]", () => {
  const route = routeSmoothArc({
    id: "label-path",
    fromRect: { x: 0, y: 100, width: 160, height: 100 },
    toRect: { x: 700, y: 100, width: 160, height: 100 },
    otherNodes: [],
  });
  const size = { width: 56, height: 22 };
  const clearDefault = placeRouteLabel(route, size, []);
  expect(clearDefault.t).toBe(0.5);
  expect(clearDefault.collides).toBe(false);

  const midpoint = pointAt(route, 0.5);
  const blocker: Rect = { x: midpoint.x - 40, y: midpoint.y - 22, width: 80, height: 44 };
  const shifted = placeRouteLabel(route, size, [blocker]);
  expect(shifted.collides).toBe(false);
  expect(shifted.t).toBeGreaterThanOrEqual(0.36);
  expect(shifted.t).toBeLessThanOrEqual(0.64);
  expect(Math.abs(shifted.t - 0.5)).toBeGreaterThan(0);
  expect(rectsOverlap(labelRectAt(shifted.point, size.width, size.height), blocker)).toBe(false);

  // Sequential compact labels with peer label boxes avoid one another along the same arc.
  const chipSize = { width: 48, height: 20 };
  const placedBoxes: Rect[] = [];
  for (let i = 0; i < 3; i += 1) {
    const placement = placeRouteLabel(route, chipSize, [], placedBoxes);
    expect(placement.t).toBeGreaterThanOrEqual(0.36);
    expect(placement.t).toBeLessThanOrEqual(0.64);
    placedBoxes.push(labelRectAt(placement.point, chipSize.width, chipSize.height));
  }
  for (let i = 0; i < placedBoxes.length; i += 1) {
    for (let j = i + 1; j < placedBoxes.length; j += 1) {
      expect(rectsOverlap(placedBoxes[i]!, placedBoxes[j]!)).toBe(false);
    }
  }
});

test("canvas-routing tangentAngleAt follows atan2(dy, dx) tangents including cross-machine arcs", () => {
  const fromRect = { x: 40, y: 60, width: 180, height: 100 };
  const toRect = { x: 980, y: 520, width: 180, height: 100 };
  const crossBlocker: Rect = { x: 480, y: 40, width: 120, height: 300 };

  const clearCross = routeSmoothArc({
    id: "cross-clear",
    fromRect,
    toRect,
    kind: "cross_machine",
    otherNodes: [],
  });
  expect(clearCross.kind).toBe("bezier");
  // Horizontal-first facing edges for cross-machine arc: exit right, enter left horizontally.
  expect(Math.abs(tangentAngleAt(clearCross, 0))).toBeLessThan(1e-6);
  expect(Math.abs(tangentAngleAt(clearCross, 1))).toBeLessThan(1e-6);

  const detouredCross = routeSmoothArc({
    id: "cross-detour",
    fromRect,
    toRect,
    kind: "cross_machine",
    otherNodes: [{ id: "wall", rect: crossBlocker }],
  });
  expect(pathIntersectsRect(detouredCross, expandRect(crossBlocker, SAFE_MARGIN))).toBe(false);
  for (const angleT of [0.05, 0.25, 0.5, 0.75, 0.95]) {
    const tan = tangentAt(detouredCross, angleT);
    const expected = Math.atan2(tan.y, tan.x);
    expect(angleDiff(tangentAngleAt(detouredCross, angleT), expected)).toBeLessThan(1e-9);

    const before = pointAt(detouredCross, angleT - 0.004);
    const after = pointAt(detouredCross, angleT + 0.004);
    const secantAngle = Math.atan2(after.y - before.y, after.x - before.x);
    expect(angleDiff(tangentAngleAt(detouredCross, angleT), secantAngle)).toBeLessThan(0.03);
  }
});

test("canvas-routing routeOrthogonalBus emits orthogonal 12px-rounded hierarchy buses vs smooth arcs", () => {
  const parent = { x: 360, y: 0, width: 180, height: 90 };
  const child = { x: 380, y: 300, width: 160, height: 90 };
  const sideNode: Rect = { x: 430, y: 140, width: 60, height: 90 };
  const bus = routeOrthogonalBus({
    id: "bus-1",
    fromRect: parent,
    toRect: child,
    kind: "hierarchy",
    otherNodes: [{ id: "side", rect: sideNode }],
  });

  expect(bus.kind).toBe("orthogonal_bus");
  expect(pathIntersectsRect(bus, sideNode)).toBe(false);
  expect(pathIntersectsRect(bus, expandRect(sideNode, SAFE_MARGIN))).toBe(false);

  // Every straight run is axis-aligned and rounded corners bridge them with cubic curves.
  let straightRuns = 0;
  let curvedCorners = 0;
  for (const seg of bus.segments) {
    const chord = Math.hypot(seg.p3.x - seg.p0.x, seg.p3.y - seg.p0.y);
    const p1OnChord = Math.abs((seg.p1.x - seg.p0.x) * (seg.p3.y - seg.p0.y) - (seg.p1.y - seg.p0.y) * (seg.p3.x - seg.p0.x)) < 1e-6;
    if (p1OnChord && chord > 0) {
      straightRuns += 1;
      const axisAligned =
        Math.abs(seg.p0.x - seg.p3.x) < 1e-6 || Math.abs(seg.p0.y - seg.p3.y) < 1e-6;
      expect(axisAligned).toBe(true);
    } else {
      curvedCorners += 1;
    }
  }
  expect(straightRuns).toBeGreaterThanOrEqual(2);
  expect(curvedCorners).toBeGreaterThanOrEqual(1);

  const smooth: RouteGeometry = routeSmoothArc({
    id: "arc-1",
    fromRect: parent,
    toRect: child,
    kind: "hierarchy",
    otherNodes: [{ id: "side", rect: sideNode }],
  });
  expect(smooth.kind).not.toBe("orthogonal_bus");
});
