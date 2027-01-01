import { expect, open, test } from "nsh/test";
import type { App, LayoutTreeNode } from "nsh/test";
import type { SceneRenderer } from "./SceneRenderer";
import {
  COLLAB_ACTIVE_STROKE_WIDTH,
  COLLAB_DIM_ARC_OPACITY,
  COLLAB_ISOLATION_RING_PX,
  COLLAB_PILL_HEIGHT,
  COLLAB_PILL_RESTING_WIDTH,
  COLLAB_RESTING_DASH,
  COLLAB_RESTING_STROKE_WIDTH,
  LEVEL1_CHILD_GAP_X,
  LEVEL1_INTERNAL_BOW_PX,
  SCENE_CROSS_ZONE_EDGES_Z_INDEX,
  SCENE_RENDERERS,
  SCENE_ZONES_GRID_Z_INDEX,
  SOFT_TERRITORY_SPEC,
  SUB_CANVAS_BUS_STROKE_WIDTH,
  SUB_CANVAS_TRANSITION_MS,
  actorDisplayTitle,
  buildCollabArcModels,
  buildLevel0ProjectCards,
  buildLevel1Model,
  collabPairKey,
  canvasFocusLinkSet,
  clampDashboardZoom,
  collabPillTestID,
  collaborationPairs,
  collapsedShellCountForZone,
  formatCanvasTaskElapsed,
  isAttentionActor,
  isCrossEnginePair,
  isShellNoiseActor,
  level0Actors,
  prLinkDisplayLabel,
  level0AttentionIds,
  level1Layout,
  orderedSceneZones,
  registerSceneRenderer,
  sceneRendererById,
  subCanvasRootActorId,
  subteamSummary,
  visibleZoneExternalActors,
  zoneMemory,
} from "./SceneRenderer";
import type { FactorySceneIR, SceneActorIR, SceneExchangePairIR, SceneMemoryIR } from "./scene-ir-contract";
import {
  BUS_CORNER_RADIUS,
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

const DASHBOARD_L0_COPY_REQUIRED = [
  "本机电脑",
  "工作室 Mini",
  "云端主机",
  "协作流",
  "仅看需处理 (2)",
  "减弱动效",
  "3 子进程 · 深入 ↗",
  "1 子进程 · 深入 ↗",
  "2 个普通终端已折叠",
  "1 个普通终端已折叠",
  "主控",
  "只读",
  "亲自处理",
  "总控与协作编排",
  "远端构建与冒烟回归",
  "@factory",
  "@mindcore",
  "@mini-runner",
] as const;

const FOREMAN_IDS = ["a-orche", "a-mind", "a-hub", "a-mini", "a-taking"] as const;
const PAIR_KEYS = [
  "a-mind::a-orche",
  "a-mini::a-orche",
  "a-hub::a-taking",
  "a-orche::a-taking",
  "a-hub::a-mini",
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

function countTestIdsWithPrefix(nodes: readonly LayoutTreeNode[], prefix: string): number {
  let count = 0;
  for (const node of nodes) {
    if (node.testID?.startsWith(prefix)) count += 1;
    count += countTestIdsWithPrefix(node.children, prefix);
  }
  return count;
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
    Component: () => null,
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

test("factory-soft-dashboard renders p2 Level 0 Foreman cards, soft territories, folded shells and arcs", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 15000 });
  await app.waitUntil(() => (app.accessibility("id:scene-cross-zone-edges")?.value ?? "").includes("pairs=5"), { timeout: 10000 });

  // Floating location HUD and zoom controls remain intact; no old flat toolbar.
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

  // Top bar/HUD keeps collaboration and motion toggles; the attention filter lives once in the shell topbar.
  expect(app.texts("id:scene-toggle-collab-flow")).toContain("协作流");
  expect(app.accessibility("id:scene-toggle-collab-flow")?.selected).toBe(true);
  expect(app.count("id:scene-toggle-attention")).toBe(0);
  expect(app.texts("id:scene-toggle-reduce-motion")).toContain("减弱动效");

  const vpBox = app.layout("id:scene-canvas-viewport");
  expect(vpBox).not.toBeNull();
  const initFitScale = Math.min(1.00, Math.max(0.55, Math.min((vpBox!.width - 30) / 1100, (vpBox!.height - 36) / 620)));
  const initFitZoom = Math.min(1.6, Math.max(0.45, Math.round(initFitScale * 100) / 100));
  await app.waitUntil(() => app.texts("id:scene-zoom-readout").join("").includes(`${Math.round(initFitZoom * 100)}%`), { timeout: 10000 });
  expect(app.count("id:scene-zoom-readout")).toBe(1);
  expect(app.count("id:statusbar-zoom")).toBe(0);

  const gridBox = app.layout("id:scene-canvas-dot-grid");
  expect(gridBox!.width).toBeGreaterThan(1000);
  expect(gridBox!.height).toBeGreaterThan(400);

  // Two-column territory layout preserved and visually unclipped.
  const primaryCol = app.layout("id:scene-primary-col");
  const remoteCol = app.layout("id:scene-remote-col");
  expect(remoteCol!.x).toBeGreaterThan(primaryCol!.x);
  expect(Math.abs(remoteCol!.y - primaryCol!.y)).toBeLessThan(2);
  expectUnclippedVisualColumns(app);

  // Level 0 renders only the 5 Foreman nodes; children and plain shells are not cards.
  for (const id of FOREMAN_IDS) {
    expect(app.shows(`id:scene-actor-${id}`)).toBe(true);
  }
  for (const id of ["a-worker", "a-blocked", "a-verify", "a-done", "s-zsh-1", "s-zsh-2", "s-zsh-3"]) {
    expect(app.count(`id:scene-actor-${id}`)).toBe(0);
  }

  // Soft territories: weak dashed 1px border, large radius, no box-in-box elevation shadow.
  expect(SOFT_TERRITORY_SPEC.borderWidth).toBe(1);
  expect(SOFT_TERRITORY_SPEC.borderStyle).toBe("dashed");
  for (const zoneId of ["local", "local-mini", "gcp-vps"]) {
    const style = app.viewStyle(`id:scene-zone-${zoneId}`)!;
    expect(style.borderWidths?.[0] ?? 0).toBeLessThanOrEqual(1);
    expect(style.boxShadow ?? []).toHaveLength(0);
    expect(style.cornerRadii?.[0] ?? 0).toBeCloseTo(28, 1);
    const borderColor = style.borderColors?.[0] ?? "#000000ff";
    expect(Number.parseInt(borderColor.slice(-2), 16)).toBeLessThan(40);
  }
  expect(app.viewStyle("id:scene-zone-local")?.backgroundColor).not.toBe(
    app.viewStyle("id:scene-zone-gcp-vps")?.backgroundColor,
  );
  expect(app.texts("id:scene-territory-title-local")).toContain("本机电脑");

  // Plain shells collapse into N 个普通终端已折叠 pills with expandable inline drawer.
  expect(app.texts("id:scene-folded-shells-local").join(" ")).toContain("2 个普通终端已折叠");
  expect(app.texts("id:scene-folded-shells-local-mini").join(" ")).toContain("1 个普通终端已折叠");
  expect(app.count("id:scene-shell-row-s-zsh-1")).toBe(0);
  await app.press("id:scene-folded-shells-local");
  expect(app.shows("id:scene-shell-row-s-zsh-1")).toBe(true);
  expect(app.accessibility("id:scene-folded-shells-local")?.expanded).toBe(true);
  await app.press("id:scene-folded-shells-local");
  expect(app.count("id:scene-shell-row-s-zsh-1")).toBe(0);

  // Sub-team capsules with warm/red anomaly micro dots and quiet healthy team.
  expect(app.texts("id:scene-subteam-pill-a-orche").join(" ")).toContain("3 子进程 · 深入 ↗");
  expect(app.shows("id:scene-subteam-anomaly-a-orche")).toBe(true);
  expect(app.viewStyle("id:scene-subteam-dot-a-orche-0")?.backgroundColor).toBe(
    hex8(theme.cssVars.dark.danger).toLowerCase(),
  );
  expect(app.viewStyle("id:scene-subteam-dot-a-orche-1")?.backgroundColor).toBe(
    hex8(theme.cssVars.dark.warn).toLowerCase(),
  );
  expect(app.count("id:scene-subteam-anomaly-a-mini")).toBe(0);
  expect(app.texts("id:scene-subteam-pill-a-mini").join(" ")).toContain("1 子进程 · 深入 ↗");
  await app.press("id:scene-subteam-pill-a-orche");
  await app.waitUntil(() => app.texts("id:action-log").join("\n").includes("enter-sub-canvas:a-orche"), { timeout: 5000 });
  expect(app.texts("id:action-log").join("\n")).not.toContain("select-actor:a-orche");
  // Task 3: sub-team capsule now also drills into Level 1; return to Level 0 for remaining L0 checks.
  await app.waitUntil(() => app.shows("id:scene-subcanvas-breadcrumb"), { timeout: 5000 });
  await app.press("id:scene-crumb-global");
  await app.waitUntil(() => app.shows("id:scene-zones-grid") && app.count("id:scene-subcanvas-breadcrumb") === 0, { timeout: 5000 });

  // Resting card minimal 3 elements; ID/repo and @他 progressively disclosed on hover.
  const calmTexts = app.texts("id:scene-actor-a-hub").join("\n");
  expect(calmTexts).toContain("@harness");
  expect(calmTexts).toContain("工作流编排与视图桥接");
  expect(calmTexts.split("只读").length - 1).toBe(1);
  expect(app.count("id:scene-actor-at-a-hub")).toBe(0);
  expect(app.count("id:scene-actor-meta-a-hub")).toBe(0);
  await app.hover("id:scene-actor-select-a-hub");
  await app.waitUntil(() => app.shows("id:scene-actor-at-a-hub"), { timeout: 5000 });
  expect(app.texts("id:scene-actor-meta-a-hub").join(" ")).toContain("a-hub");
  await app.press("id:scene-actor-at-a-hub");
  expect(app.texts("id:action-log").join("\n")).toContain("quick-at:a-hub");
  await app.hover("id:scene-zoom-in");
  await app.waitUntil(() => app.count("id:scene-actor-at-a-hub") === 0, { timeout: 5000 });

  // Resting collab arcs at zIndex strictly below card layer, 1.25px stroke, 2px ring.
  expect(SCENE_CROSS_ZONE_EDGES_Z_INDEX).toBeLessThan(SCENE_ZONES_GRID_Z_INDEX);
  expect(SCENE_ZONES_GRID_Z_INDEX).toBe(2);
  expect(COLLAB_RESTING_STROKE_WIDTH).toBe(1.25);
  expect(COLLAB_ACTIVE_STROKE_WIDTH).toBe(1.9);
  expect(COLLAB_ISOLATION_RING_PX).toBe(2);
  const worldNode = findLayoutNode(app.layoutTree(), "scene-canvas-world")!;
  const crossIdx = worldNode.children.findIndex((node) => node.testID === "scene-cross-zone-edges");
  const gridIdx = worldNode.children.findIndex((node) => node.testID === "scene-zones-grid");
  expect(crossIdx).toBeGreaterThanOrEqual(0);
  expect(gridIdx).toBeGreaterThan(crossIdx);
  const restingSummary = app.accessibility("id:scene-cross-zone-edges")?.value ?? "";
  expect(restingSummary).toContain("z=1");
  expect(restingSummary).toContain("stroke=1.25");
  expect(restingSummary).toContain("ring=2");
  expect(restingSummary).toContain("dash=4 4");
  expect(restingSummary).toContain(`dimOpacity=${COLLAB_DIM_ARC_OPACITY}`);

  // Count capsules carry 2px canvas-bg isolation rings; resting silent, active topic capsule + arc lit.
  expect(countTestIdsWithPrefix(app.layoutTree(), "scene-collab-pill-")).toBe(5);
  for (const key of PAIR_KEYS) {
    const pillId = `id:${collabPillTestID(key)}`;
    expect(app.shows(pillId)).toBe(true);
    const pillStyle = app.viewStyle(pillId)!;
    expect(pillStyle.borderWidths?.[0]).toBe(2);
    expect(pillStyle.borderColors?.[0]?.toLowerCase()).toBe(hex8(theme.cssVars.dark["canvas-bg"]).toLowerCase());
  }
  const quietPill = `id:${collabPillTestID("a-hub::a-mini")}`;
  expect(app.accessibility(quietPill)?.value).toBe("resting");
  expect(app.texts(quietPill).join(" ")).not.toContain("远端心跳备忘");

  await app.hover(quietPill);
  await app.waitUntil(() => (app.accessibility(quietPill)?.value ?? "") === "active", { timeout: 5000 });
  expect(app.texts(quietPill).join(" ")).toContain("远端心跳备忘");
  const activeSummary = app.accessibility("id:scene-collab-active-edges")?.value ?? "";
  expect(activeSummary).toContain("stroke=1.9");
  expect(activeSummary).toContain("color=accent");
  expect(activeSummary).toContain("a-hub::a-mini");
  await app.press(quietPill);
  await app.waitUntil(() => app.texts("id:action-log").join("\n").includes("select-exchange:a-hub::a-mini"), { timeout: 5000 });

  // No per-zone Memory cards or View 1 dumps on Level 0 (memory moves to Level 1 in Task 3).
  for (const id of ["scene-memory-select-f-1", "scene-memory-select-f-2", "scene-summary-card", "scene-decision-section", "scene-memory-section"]) {
    expect(app.count(`id:${id}`)).toBe(0);
  }
  expect(app.count("id:scene-topology-edges-local")).toBe(0);
  const body = app.texts().join("\n");
  expect(body).not.toContain("此刻全局速览");
  expect(body).not.toContain("首页主色调选暖色还是冷色？");

  // Mini-map and legend preserved at bottom corners.
  const mmHudBox = app.layout("id:scene-minimap-hud")!;
  const mmCanvasBox = app.layout("id:scene-minimap-canvas")!;
  expect(mmCanvasBox.width).toBeCloseTo(198, 0);
  expect(mmCanvasBox.height).toBeCloseTo(110, 0);
  expect(Math.abs(mmHudBox.x - (vpBox!.x + 14))).toBeLessThan(2);
  const legendBox = app.layout("id:scene-status-legend")!;
  expect(legendBox.y).toBeGreaterThan(vpBox!.y + vpBox!.height / 2);
  expect(legendBox.x).toBeGreaterThan(mmHudBox.x + 198);
  const legendText = app.texts("id:scene-status-legend").join(" ");
  for (const label of ["进行中", "等你决定", "亲自处理", "外部会话"]) {
    expect(legendText).toContain(label);
  }
});

test("HUD toggles dim attention focus in place, collab flow and motion", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => (app.accessibility("id:scene-cross-zone-edges")?.value ?? "").includes("pairs=5"), { timeout: 15000 });

  // 仅看需处理 (N): controlled by the shell topbar filter; keeps every node/arc and dims non-attention ones (p2 semantics: node .18, arc .09).
  expect(app.count("id:scene-toggle-attention")).toBe(0);
  await app.press("id:btn-focus-attention");
  for (const id of FOREMAN_IDS) expect(app.shows(`id:scene-actor-${id}`)).toBe(true);
  expect(app.viewStyle("id:scene-actor-a-orche")?.effectiveOpacity).toBeCloseTo(1, 5);
  expect(app.viewStyle("id:scene-actor-a-taking")?.effectiveOpacity).toBeCloseTo(1, 5);
  for (const id of ["a-mind", "a-hub", "a-mini"]) {
    expect(app.viewStyle(`id:scene-actor-${id}`)?.effectiveOpacity).toBeCloseTo(0.18, 5);
  }
  await app.waitUntil(() => {
    const value = app.accessibility("id:scene-cross-zone-edges")?.value ?? "";
    return value.includes("focus=1") && value.includes("pairs=5");
  }, { timeout: 10000 });
  const focusedSummary = app.accessibility("id:scene-cross-zone-edges")?.value ?? "";
  expect(focusedSummary).toContain("dash=4 4");
  expect(focusedSummary).toContain(`dimOpacity=${COLLAB_DIM_ARC_OPACITY}`);
  expect(COLLAB_RESTING_DASH).toEqual([4, 4]);
  const dimKeys = (/dimKeys=([^;]*)/.exec(focusedSummary)?.[1] ?? "").split(",").filter((key) => key !== "");
  expect(dimKeys).toEqual(["a-hub::a-mini"]);
  for (const key of PAIR_KEYS) expect(app.shows(`id:${collabPillTestID(key)}`)).toBe(true);
  expect(app.viewStyle(`id:${collabPillTestID("a-orche::a-taking")}`)?.effectiveOpacity).toBeCloseTo(1, 5);
  expect(app.viewStyle(`id:${collabPillTestID("a-mind::a-orche")}`)?.effectiveOpacity).toBeCloseTo(1, 5);
  expect(app.viewStyle(`id:${collabPillTestID("a-hub::a-mini")}`)?.effectiveOpacity).toBeCloseTo(0.14, 5);
  await app.press("id:btn-focus-attention");
  await app.waitUntil(() => {
    const value = app.accessibility("id:scene-cross-zone-edges")?.value ?? "";
    return value.includes("focus=0") && value.includes("pairs=5");
  }, { timeout: 10000 });
  for (const id of FOREMAN_IDS) expect(app.viewStyle(`id:scene-actor-${id}`)?.effectiveOpacity).toBeCloseTo(1, 5);

  // 协作流 toggle hides/shows the whole collaboration arc + capsule layer.
  await app.press("id:scene-toggle-collab-flow");
  expect(app.accessibility("id:scene-toggle-collab-flow")?.selected).toBe(false);
  expect(app.count("id:scene-cross-zone-edges")).toBe(0);
  expect(app.count("id:scene-collab-pills")).toBe(0);
  expect(countTestIdsWithPrefix(app.layoutTree(), "scene-collab-pill-")).toBe(0);
  await app.press("id:scene-toggle-collab-flow");
  await app.waitUntil(() => (app.accessibility("id:scene-cross-zone-edges")?.value ?? "").includes("pairs=5"), { timeout: 10000 });

  // 减弱动效 toggle state.
  await app.press("id:scene-toggle-reduce-motion");
  expect(app.accessibility("id:scene-toggle-reduce-motion")?.selected).toBe(true);
  expect(app.accessibility("id:scene-toggle-reduce-motion")?.pressed).toBe("true");

  const log = app.texts("id:action-log").join(" ");
  expect(log).toContain("collab-flow:false");
  expect(log).toContain("collab-flow:true");
  expect(log).toContain("reduce-motion:true");
});

test("zero-project empty IR hides all four corner HUDs, minimap, and zoom readout", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 15000 });
  await app.waitUntil(() => app.shows("id:scene-loc-filters"), { timeout: 10000 });

  await app.press("id:btn-toggle-empty-ir");
  await app.waitUntil(
    () =>
      !app.shows("id:scene-loc-filters") &&
      !app.shows("id:scene-top-bar-hud") &&
      !app.shows("id:scene-minimap-hud") &&
      !app.shows("id:scene-bottom-right-hud"),
    { timeout: 10000 },
  );
  expect(app.count("id:scene-minimap")).toBe(0);
  expect(app.count("id:scene-zoom-readout")).toBe(0);
  expect(app.count("id:scene-actor-a-orche")).toBe(0);

  // Restoring data brings the corner HUDs back with exactly one zoom readout.
  await app.press("id:btn-toggle-empty-ir");
  await app.waitUntil(
    () =>
      app.shows("id:scene-loc-filters") &&
      app.shows("id:scene-top-bar-hud") &&
      app.shows("id:scene-minimap-hud") &&
      app.shows("id:scene-bottom-right-hud"),
    { timeout: 10000 },
  );
  expect(app.count("id:scene-zoom-readout")).toBe(1);
});

test("native NSH reducedMotion signal drives SceneRenderer motion immediately", async () => {
  const app = await open(ENTRY, { ...DESKTOP, reducedMotion: true });
  await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 15000 });
  await app.waitUntil(
    () => (app.accessibility("id:scene-dashboard")?.value ?? "").includes("reduceMotion=1"),
    { timeout: 10000 },
  );
  expect(app.accessibility("id:scene-toggle-reduce-motion")?.selected).toBe(true);
  await app.press("id:scene-subteam-pill-a-orche");
  await app.waitUntil(
    () =>
      app.shows("id:scene-subcanvas-stage") &&
      (app.accessibility("id:scene-dashboard")?.value ?? "").includes("sub=a-orche"),
    { timeout: 10000 },
  );
  expect(app.accessibility("id:scene-dashboard")?.value).toContain("transitionMs=0");
});

test("exchange_observed events trigger restrained arc pulses respecting reduced motion", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => (app.accessibility("id:scene-cross-zone-edges")?.value ?? "").includes("pairs=5"), { timeout: 15000 });

  if (app.accessibility("id:scene-toggle-reduce-motion")?.selected !== false) {
    await app.press("id:scene-toggle-reduce-motion");
  }
  expect(app.accessibility("id:scene-toggle-reduce-motion")?.selected).toBe(false);

  // Pulse 1 (motion enabled): active arc keeps accent stroke, tangent arrow, expanded topic and pulse node.
  await app.press("id:btn-emit-exchange");
  await app.waitUntil(() => {
    const text = app.accessibility("id:scene-collab-active-edges")?.value ?? "";
    return (
      text.includes("pulseCount=1") &&
      text.includes("lastPulse=a-orche::a-taking") &&
      text.includes("motion=1") &&
      text.includes("pulseActive=1") &&
      text.includes("pulseNode=1") &&
      text.includes("active=a-orche::a-taking") &&
      text.includes("arrows=a-orche::a-taking") &&
      text.includes("topics=a-orche::a-taking") &&
      text.includes("color=accent")
    );
  }, { timeout: 10000 });
  expect(app.texts(`id:${collabPillTestID("a-orche::a-taking")}`).join(" ")).toContain("异常接管协作同步");

  // Enable 减弱动效: active arc/topic/arrow still render without a transient pulse node.
  await app.press("id:scene-toggle-reduce-motion");
  await app.press("id:btn-emit-exchange");
  await app.waitUntil(() => {
    const text = app.accessibility("id:scene-collab-active-edges")?.value ?? "";
    return (
      text.includes("pulseCount=2") &&
      text.includes("lastPulse=a-mind::a-orche") &&
      text.includes("motion=0") &&
      text.includes("reduceMotion=1") &&
      text.includes("pulseActive=1") &&
      text.includes("pulseNode=0") &&
      text.includes("active=a-mind::a-orche") &&
      text.includes("arrows=a-mind::a-orche") &&
      text.includes("topics=a-mind::a-orche")
    );
  }, { timeout: 10000 });
  expect(app.texts(`id:${collabPillTestID("a-mind::a-orche")}`).join(" ")).toContain("检索快照进度同步");
});

test("real W1 exchange_observed shapes light target card pulse without fabricated Foreman peers", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => (app.accessibility("id:scene-cross-zone-edges")?.value ?? "").includes("pairs=5"), { timeout: 15000 });
  if (app.accessibility("id:scene-toggle-reduce-motion")?.selected !== false) {
    await app.press("id:scene-toggle-reduce-motion");
  }

  // Real sendToAlias shape: fromActorId "hub-chief", toActorId target address (no matching pair model).
  await app.press("id:btn-emit-hub-chief-address");
  await app.waitUntil(() => {
    const text = app.accessibility("id:scene-collab-active-edges")?.value ?? "";
    return (
      text.includes("pulseNode=1") &&
      text.includes("targetPulse=a-mind") &&
      text.includes("lastPulse=target:a-mind") &&
      text.includes("pulseActive=1")
    );
  }, { timeout: 10000 });
  // No random Foreman pair arc is lit for a hub-chief -> target direct send.
  expect(/active=([^;]*)/.exec(app.accessibility("id:scene-collab-active-edges")?.value ?? "")?.[1]).toBe("");

  // Target is a child actor id: resolves to its Level 0 root card (a-orche).
  await app.press("id:btn-emit-hub-chief-child");
  await app.waitUntil(() => {
    const text = app.accessibility("id:scene-collab-active-edges")?.value ?? "";
    return text.includes("pulseNode=1") && text.includes("targetPulse=a-orche") && text.includes("lastPulse=target:a-orche");
  }, { timeout: 10000 });

  // Bare address segment fromAddr (e.g. HC_FROM without machine prefix) resolves to pair arc.
  await app.press("id:btn-emit-bare-from");
  await app.waitUntil(() => {
    const text = app.accessibility("id:scene-collab-active-edges")?.value ?? "";
    return (
      text.includes("pulseNode=1") &&
      text.includes("lastPulse=a-mind::a-orche") &&
      /active=([^;]*)/.exec(text)?.[1] === "a-mind::a-orche"
    );
  }, { timeout: 10000 });

  // Alias fromActorId also maps to the actor id pair.
  await app.press("id:btn-emit-alias-from");
  await app.waitUntil(() => {
    const text = app.accessibility("id:scene-collab-active-edges")?.value ?? "";
    return text.includes("pulseNode=1") && /active=([^;]*)/.exec(text)?.[1] === "a-mind::a-orche";
  }, { timeout: 10000 });
});

test("exchange_observed updates the canvas in place without resetting pan, zoom or selection", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => (app.accessibility("id:scene-cross-zone-edges")?.value ?? "").includes("pairs=5"), { timeout: 15000 });
  await app.waitUntil(() => app.texts("id:action-log").join("|").includes("zoom:"), { timeout: 10000 });

  await app.press("id:scene-reset-canvas");
  await app.press("id:scene-zoom-in");
  await app.waitUntil(() => app.texts("id:scene-zoom-readout").join("").includes("112%"), { timeout: 5000 });
  await app.drag("id:scene-canvas-viewport", { x: 70, y: 45 });
  await app.waitUntil(() => app.accessibility("id:scene-canvas-viewport")?.value !== "zoom 112%; pan 16,16", { timeout: 5000 });
  await app.press("id:scene-actor-select-a-mind");
  await app.waitUntil(() => app.shows("id:scene-actor-at-a-mind"), { timeout: 5000 });
  const viewportBefore = app.accessibility("id:scene-canvas-viewport")?.value ?? "";
  const logBefore = app.texts("id:action-log").join("|");
  expect(viewportBefore).toContain("zoom 112%");

  // Resting pair capsule is a numeric dot; activation flips it to active and reveals the topic.
  const pairKey = "a-orche::a-taking";
  const activePill = `id:${collabPillTestID(pairKey)}`;
  expect(app.count("id:scene-collab-topic-a-orche-a-taking")).toBe(0);
  expect(app.accessibility(activePill)?.value).toBe("resting");
  const restingPillText = app.texts(activePill).join(" ").trim();
  expect(restingPillText).toBe("5");
  expect(restingPillText).not.toContain("⇄");
  expect(restingPillText).not.toContain("→");

  await app.press("id:btn-emit-exchange");
  await app.waitUntil(() => {
    const text = app.accessibility("id:scene-collab-active-edges")?.value ?? "";
    return text.includes("pulseCount=1") && text.includes("pulseNode=1") && text.includes(pairKey);
  }, { timeout: 10000 });

  // Active arc, arrow and topic capsule stay visible inside the active window.
  const activeSummary = app.accessibility("id:scene-collab-active-edges")?.value ?? "";
  expect(activeSummary).toContain("color=accent");
  expect(activeSummary).toContain(`lastPulse=${pairKey}`);
  expect((/active=([^;]*)/.exec(activeSummary)?.[1] ?? "").split(",")).toContain(pairKey);
  expect((/arrows=([^;]*)/.exec(activeSummary)?.[1] ?? "").split(",")).toContain(pairKey);
  expect((/topics=([^;]*)/.exec(activeSummary)?.[1] ?? "").split(",")).toContain(pairKey);
  expect(app.shows("id:scene-collab-topic-a-orche-a-taking")).toBe(true);
  expect(app.accessibility(activePill)?.value).toBe("active");
  expect(app.texts("id:scene-collab-topic-a-orche-a-taking").join(" ")).toContain("⇄ 异常接管协作同步");
  expect(app.texts(`id:${collabPillTestID(pairKey)}`).join(" ")).toContain("异常接管协作同步");
  const activePillBox = app.layout(activePill)!;
  for (const id of FOREMAN_IDS) {
    expect(rectsOverlap(activePillBox, app.layout(`id:scene-actor-${id}`)!)).toBe(false);
  }

  // The canvas subtree was not remounted: viewport, selection and zoom log stay intact.
  expect(app.accessibility("id:scene-canvas-viewport")?.value).toBe(viewportBefore);
  expect(app.shows("id:scene-actor-at-a-mind")).toBe(true);
  expect(app.texts("id:action-log").join("|")).toBe(`${logBefore}|emit-exchange:1`);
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
  const fitScale = Math.min(1.00, Math.max(0.55, Math.min((vpLayout.width - 30) / 1100, (vpLayout.height - 36) / 620)));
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

  // Hover focus dims non-collaborating Foreman cards while keeping exchange peers bright.
  await app.hover("id:scene-zoom-in");
  await app.hover("id:scene-actor-select-a-mind");
  await app.waitUntil(() => (app.viewStyle("id:scene-actor-a-hub")?.effectiveOpacity ?? 1) < 0.5, { timeout: 5000 });
  expect(app.viewStyle("id:scene-actor-a-mind")?.effectiveOpacity).toBeCloseTo(1, 5);
  expect(app.viewStyle("id:scene-actor-a-orche")?.effectiveOpacity).toBeCloseTo(1, 5);
  expect(app.viewStyle("id:scene-actor-a-hub")?.effectiveOpacity).toBeCloseTo(0.18, 5);
  expect(app.viewStyle("id:scene-actor-a-mini")?.effectiveOpacity).toBeCloseTo(0.18, 5);
  expect(app.viewStyle("id:scene-actor-a-taking")?.effectiveOpacity).toBeCloseTo(0.18, 5);
  expect(app.accessibility("id:scene-collab-active-edges")?.value ?? "").toContain("a-mind::a-orche");

  await app.hover("id:scene-zoom-in");
  await app.waitUntil(() => Math.abs((app.viewStyle("id:scene-actor-a-hub")?.effectiveOpacity ?? 0) - 1) < 0.001, { timeout: 5000 });

  // Selected card focus: accent border and linked-only dim.
  await app.press("id:scene-actor-select-a-mind");
  await app.waitUntil(() => (app.viewStyle("id:scene-actor-a-hub")?.effectiveOpacity ?? 1) < 0.5, { timeout: 5000 });
  expect(app.viewStyle("id:scene-actor-a-mind")?.effectiveOpacity).toBeCloseTo(1, 5);
  expect(app.viewStyle("id:scene-actor-a-orche")?.effectiveOpacity).toBeCloseTo(1, 5);
  expect(app.viewStyle("id:scene-actor-a-mind")?.borderColors?.[0]?.toLowerCase()).toBe(
    hex8(theme.cssVars.dark.accent).toLowerCase(),
  );
  expect(app.shows("id:scene-actor-at-a-mind")).toBe(true);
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
    }

    const body = app.texts().join("\n");
    if (rendererId === "plain-list") {
      for (const required of BOSS_COPY_REQUIRED) {
        expect(body).toContain(required);
      }
      for (const shared of SHARED_TITLES) {
        expect(body).toContain(shared);
      }
      expect(body).toContain("此刻全局速览");
      expect(body).toContain("首页主色调选暖色还是冷色？");
      expect(body).toContain("已记住 8 条偏好 · 2 条新经验等你点头");
      for (const actionLabel of ["打开在线预览", "我来亲自接手", "交还给团队"]) {
        expect(body).toContain(actionLabel);
      }
    } else {
      for (const required of DASHBOARD_L0_COPY_REQUIRED) {
        expect(body).toContain(required);
      }
      expect(body).not.toContain("项目偏好与经验");
      expect(body).not.toContain("此刻全局速览");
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
    if (themeMode === "list") {
      await app.waitUntil(() => app.texts().join("\n").includes("Mindcore 0.6.2"), { timeout: 10000 });
      const expertBody = app.texts().join("\n");
      const sharedExpert = [
        "local", "local-mini", "100.108.6.56", "gcp-vps", "mstar.tailnet.ts.net",
        "local/hc-orche-1", "feat/home-visual", "default-high", "claude-sonnet-4",
        "rev 12", "capture", "bundleId", "prRef", "bundle-778", "PR-42",
      ];
      for (const expected of sharedExpert) expect(expertBody).toContain(expected);
      for (const expected of ["底层地址", "分支", "OpenUI", "0 Token", "0.6E", "PetCue", "rev 3", "bundle-dec-9", "PR-99", "pm"]) {
        expect(expertBody).toContain(expected);
      }
      expect(app.shows("id:scene-plain-expert-col")).toBe(true);
      expect(app.texts().join("\n")).toContain("02:05");

      await app.press("id:btn-detail-mode");
      await app.waitUntil(() => !app.texts().join("\n").includes("Mindcore 0.6.2"), { timeout: 10000 });
      const collapsedList = app.texts().join("\n");
      for (const expertOnly of ["Mindcore 0.6.2", "OpenUI", "bundleId", "prRef", "PetCue:", "0 Token", "feat/home-visual", "claude-sonnet-4"]) {
        expect(collapsedList).not.toContain(expertOnly);
      }
      for (const banned of LAYER1_BANNED) expect(collapsedList).not.toContain(banned);
      expect(collapsedList).toContain("02:05");
    } else {
      // Level 0 expert mode exposes Foreman card + soft territory expert chips, never subordinate cards.
      await app.waitUntil(() => app.shows("id:scene-actor-expert-a-orche"), { timeout: 10000 });
      const expertBody = app.texts().join("\n");
      const dashboardExpert = [
        "local", "local-mini", "100.108.6.56", "gcp-vps", "mstar.tailnet.ts.net",
        "local/hc-orche-1", "feat/home-visual", "default-high", "bundleId", "prRef", "bundle-778", "PR-42", "pm",
      ];
      for (const expected of dashboardExpert) expect(expertBody).toContain(expected);
      expect(app.shows("id:scene-zone-expert-local")).toBe(true);
      expect(expertBody).toContain("已进行 00:02:05");
      const expertFont = app.spanStyle("text:已进行 00:02:05").fontFamily ?? null;
      expect(expertFont).toBeTruthy();

      await app.press("id:btn-detail-mode");
      await app.waitUntil(() => !app.texts().join("\n").includes("feat/home-visual"), { timeout: 10000 });
      const collapsedBody = app.texts().join("\n");
      for (const expertOnly of ["bundleId", "prRef", "local/hc-orche-1", "feat/home-visual", "claude-sonnet-4", "已进行 00:02:05"]) {
        expect(collapsedBody).not.toContain(expertOnly);
      }
      for (const banned of LAYER1_BANNED) expect(collapsedBody).not.toContain(banned);
      expect(collapsedBody).toContain("3 子进程 · 深入 ↗");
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

test("canvasFocusLinkSet links cross-machine children to their parent Foreman", () => {
  const base = buildActor("o-local", { address: "local/o", title: "本机总管", engineProfile: "OMP" });
  const actors = [
    base,
    { ...base, id: "o-mini", machineId: "mini", address: "mini/o" },
    { ...base, id: "w-remote", machineId: "mini", address: "mini/w", kind: "managed_subagent" as const, role: "pm" as const, parentId: "o-local", engineProfile: "Codex" },
  ];
  expect([...canvasFocusLinkSet(actors, "w-remote")].sort()).toEqual(["o-local", "w-remote"]);
  expect(canvasFocusLinkSet(actors, null).size).toBe(0);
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
            ["scene-actor-select-a-taking", "select-actor:a-taking"],
            ["scene-actor-select-a-hub", "select-actor:a-hub"],
            ["scene-subteam-pill-a-orche", "enter-sub-canvas:a-orche"],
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
  expect(app.texts().join("\n")).toContain("自定义小屋看到 12 个事项与 1 件拍板");
  await app.press("id:custom-theme-pick");
  await app.waitUntil(() => app.texts().join("\n").includes("select-actor:a-orche"), { timeout: 10000 });
});

test("populated multi-machine p2 fixture renders deterministically and captures PNG on graphical targets", async () => {
  const app = await open(ENTRY, { ...DESKTOP, storage: { "mstar.p2.pureCapture": "1" } });
  await app.setViewport(1440, 960);
  await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 15000 });
  await app.waitUntil(() => (app.accessibility("id:scene-cross-zone-edges")?.value ?? "").includes("pairs=5"), { timeout: 10000 });

  // Multi-machine soft territories, Level 0 Foreman cards, folded shells, sub-team capsules, HUD toggles.
  expect(app.accessibility("id:scene-zones-grid")?.label).toBe("空间分区 双列");
  expectUnclippedVisualColumns(app);
  expect(app.count("id:scene-canvas-toolbar")).toBe(0);
  for (const machineId of ["local", "local-mini", "gcp-vps"]) {
    expect(app.shows(`id:scene-zone-${machineId}`)).toBe(true);
  }
  for (const id of FOREMAN_IDS) expect(app.shows(`id:scene-actor-${id}`)).toBe(true);
  for (const id of ["a-worker", "a-blocked", "a-verify", "a-done"]) {
    expect(app.count(`id:scene-actor-${id}`)).toBe(0);
  }
  expect(app.texts("id:scene-subteam-pill-a-orche").join(" ")).toContain("3 子进程 · 深入 ↗");
  expect(app.shows("id:scene-subteam-anomaly-a-orche")).toBe(true);
  expect(app.texts("id:scene-folded-shells-local").join(" ")).toContain("2 个普通终端已折叠");
  expect(app.shows("id:scene-toggle-collab-flow")).toBe(true);
  expect(app.count("id:scene-toggle-attention")).toBe(0);
  expect(app.shows("id:scene-toggle-reduce-motion")).toBe(true);
  expect(app.texts("id:scene-dashboard").join("\n")).not.toContain("仅看需处理");

  // Level 0 has no inline takeover/handback buttons, memory cards, or L2 list dumps.
  expect(app.count("id:scene-actor-takeover-a-worker")).toBe(0);
  expect(app.count("id:scene-actor-handback-a-taking")).toBe(0);
  expect(app.count("id:scene-decision-jump-d-1")).toBe(0);
  expect(app.count("id:scene-memory-select-f-1")).toBe(0);
  expect(app.count("id:scene-decision-section")).toBe(0);
  expect(app.shows("id:scene-status-legend")).toBe(true);
  expect(app.shows("id:scene-minimap")).toBe(true);
  expect(app.layout("id:scene-minimap-canvas")?.width).toBeCloseTo(198, 0);
  expect(app.layout("id:scene-minimap-canvas")?.height).toBeCloseTo(110, 0);

  // Resting collaboration capsules are micro numeric dots only; no topic text or direction arrows.
  expect(countTestIdsWithPrefix(app.layoutTree(), "scene-collab-topic-")).toBe(0);
  const restingPills: readonly (readonly [string, string])[] = [
    ["a-mind::a-orche", "4"],
    ["a-mini::a-orche", "3"],
    ["a-hub::a-taking", "2"],
    ["a-orche::a-taking", "5"],
    ["a-hub::a-mini", "1"],
  ];
  for (const [key, count] of restingPills) {
    const pillId = `id:${collabPillTestID(key)}`;
    expect(app.accessibility(pillId)?.value).toBe("resting");
    const restingText = app.texts(pillId).join(" ").trim();
    expect(restingText).toBe(count);
    expect(restingText).not.toContain("⇄");
    expect(restingText).not.toContain("→");
  }

  const worldNode = findLayoutNode(app.layoutTree(), "scene-canvas-world")!;
  const crossIdx = worldNode.children.findIndex((node) => node.testID === "scene-cross-zone-edges");
  const gridIdx = worldNode.children.findIndex((node) => node.testID === "scene-zones-grid");
  expect(crossIdx).toBeGreaterThanOrEqual(0);
  expect(gridIdx).toBeGreaterThan(crossIdx);
  expect(SCENE_CROSS_ZONE_EDGES_Z_INDEX).toBeLessThan(SCENE_ZONES_GRID_Z_INDEX);

  const outPath = process.env["MSTAR_P2_PNG_PATH"] ?? ".nsh/test/p2-canvas.png";
  try {
    const bytes = await app.screenshot(outPath);
    expect(bytes.byteLength).toBeGreaterThan(1000);
    expect(Array.from(bytes.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
  } catch (error) {
    // Pure headless engines draw no pixels; --target macos --headless draws real PNGs.
    if (!String(error).includes("needs a real platform")) throw error;
  }

  // Hover expands the topic capsule and must clear every card bounding box; other capsules stay numeric.
  const hoveredPill = `id:${collabPillTestID("a-mind::a-orche")}`;
  await app.hover(hoveredPill);
  await app.waitUntil(() => app.shows("id:scene-collab-topic-a-mind-a-orche"), { timeout: 5000 });
  expect(app.accessibility(hoveredPill)?.value).toBe("active");
  expect(app.texts("id:scene-collab-topic-a-mind-a-orche").join(" ")).toContain("⇄ 检索快照进度同步");
  const expandedPillBox = app.layout(hoveredPill)!;
  for (const id of FOREMAN_IDS) {
    expect(rectsOverlap(expandedPillBox, app.layout(`id:scene-actor-${id}`)!)).toBe(false);
  }
  expect(app.texts(`id:${collabPillTestID("a-hub::a-mini")}`).join(" ").trim()).toBe("1");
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

test("Level 0 helpers filter Foreman nodes, fold plain shells and bubble sub-team anomalies", () => {
  const actors: SceneActorIR[] = [
    buildActor("f1", { alias: "factory", state: "working" }),
    { ...buildActor("f2", { machineId: "mini", kind: "external_hc", role: "external", state: "idle" }), isShellNoise: false },
    buildActor("c1", { parentId: "f1", kind: "managed_subagent", role: "pm", state: "waiting_decision" }),
    buildActor("c2", { parentId: "f1", kind: "managed_subagent", role: "mgr", state: "blocked" }),
    buildActor("c3", { parentId: "f2", kind: "managed_subagent", role: "pm", state: "working" }),
    { ...buildActor("sh1", { kind: "external_hc", role: "external", state: "idle" }), isShellNoise: true },
    { ...buildActor("sh2", { kind: "external_hc", role: "external", state: "idle" }), agentKind: "zsh" },
    buildActor("orphan", { parentId: "missing-parent", kind: "managed_subagent", state: "idle" }),
  ];
  expect(isShellNoiseActor(actors.find((a) => a.id === "sh1")!)).toBe(true);
  expect(isShellNoiseActor(actors.find((a) => a.id === "sh2")!)).toBe(true);
  expect(isShellNoiseActor(actors[0]!)).toBe(false);

  expect(level0Actors(actors).map((a) => a.id)).toEqual(["f1", "f2", "orphan"]);
  const sub1 = subteamSummary("f1", actors);
  expect(sub1.count).toBe(2);
  expect(sub1.attentionCount).toBe(2);
  expect(sub1.hasAttention).toBe(true);
  expect(sub1.label).toBe("2 子进程 · 深入 ↗");
  const sub2 = subteamSummary("f2", actors);
  expect(sub2.count).toBe(1);
  expect(sub2.hasAttention).toBe(false);

  const attn = level0AttentionIds(actors);
  expect([...attn].sort()).toEqual(["f1"]);
  expect(isAttentionActor(actors[0]!)).toBe(false);
  expect(isAttentionActor({ ...actors[0]!, takingOver: true })).toBe(true);
  expect(isAttentionActor({ ...actors[0]!, state: "taking_over" })).toBe(true);
  expect(collapsedShellCountForZone(actors.filter((a) => a.machineId === "local"), true, 36)).toBe(36);
  expect(collapsedShellCountForZone(actors.filter((a) => a.machineId === "local"), false, 36)).toBe(2);

  const pairList: SceneExchangePairIR[] = [
    {
      pairKey: "x", actorAId: "f1", actorBId: "f2", count: 2, bidirectional: true,
      latestDirection: "a_to_b", latestAtMs: 10, latestKind: "sync", latestSummary: "同步", crossSpace: true,
    },
  ];
  const fallbackIr: FactorySceneIR = {
    schemaVersion: 1, generatedAtMs: 100, machines: [], factories: [], actors,
    decisions: [], memories: [], recentExchanges: [
      { id: "r1", fromActorId: "f1", toActorId: "f2", fromAlias: "a", toAlias: "b", protocol: "hc_envelope", kind: "sync", summary: "第一条", body: "", occurredAtMs: 100 },
      { id: "r2", fromActorId: "f2", toActorId: "f1", fromAlias: "b", toAlias: "a", protocol: "hc_envelope", kind: "task", summary: "最新回执", body: "", occurredAtMs: 200 },
    ],
    summary: { ...EMPTY_SUMMARY },
  };
  const derived = collaborationPairs(fallbackIr);
  expect(derived).toHaveLength(1);
  expect(derived[0]!.count).toBe(2);
  expect(derived[0]!.bidirectional).toBe(true);
  expect(derived[0]!.latestDirection).toBe("b_to_a");
  expect(derived[0]!.latestSummary).toBe("最新回执");
  expect(derived[0]!.crossSpace).toBe(true);
  const irWithPairs: FactorySceneIR = { ...fallbackIr, exchanges: pairList };
  expect(collaborationPairs(irWithPairs)).toBe(pairList);
});

test("buildCollabArcModels routes arcs with 0 card penetration, spread ports, clear labels and tangent arrows", () => {
  const rects: Record<string, Rect> = {
    n1: { x: 0, y: 40, width: 200, height: 110 },
    n2: { x: 400, y: 40, width: 200, height: 110 },
    n3: { x: 800, y: 40, width: 200, height: 110 },
    mid: { x: 400, y: 210, width: 200, height: 110 },
    n4: { x: 180, y: 390, width: 200, height: 110 },
    n5: { x: 640, y: 390, width: 200, height: 110 },
  };
  const mkPair = (id: string, a: string, b: string, dir: "a_to_b" | "b_to_a", cross: boolean): SceneExchangePairIR => ({
    pairKey: id, actorAId: a, actorBId: b, count: 2, bidirectional: dir === "a_to_b" ? false : true,
    latestDirection: dir, latestAtMs: 1, latestKind: "sync", latestSummary: "桥接协作主题同步", crossSpace: cross,
  });
  // n1 fans out to 4 peers (several sharing n1's right/bottom side), plus an arc behind the central obstacle.
  const pairs: SceneExchangePairIR[] = [
    mkPair("p1", "n1", "n2", "a_to_b", false),
    mkPair("p2", "n1", "n3", "a_to_b", true),
    mkPair("p3", "n4", "n1", "b_to_a", false),
    mkPair("p4", "n1", "mid", "b_to_a", true),
    mkPair("p5", "n4", "n5", "a_to_b", true),
  ];
  const models = buildCollabArcModels({ pairs, rects, nodeIds: Object.keys(rects) });
  expect(models).toHaveLength(5);

  const labelBoxes: Rect[] = [];
  for (const model of models) {
    for (const [id, card] of Object.entries(rects)) {
      if (id === model.fromActorId || id === model.toActorId) continue;
      expect(pathIntersectsRect(model.route, card)).toBe(false);
      expect(pathIntersectsRect(model.route, expandRect(card, SAFE_MARGIN))).toBe(false);
    }
    expect(model.labelT).toBeGreaterThanOrEqual(0.36);
    expect(model.labelT).toBeLessThanOrEqual(0.64);
    const box = labelRectAt(model.labelPoint, model.labelWidth, 26);
    for (const card of Object.values(rects)) {
      expect(rectsOverlap(box, card)).toBe(false);
    }
    for (const other of labelBoxes) expect(rectsOverlap(box, other)).toBe(false);
    labelBoxes.push(box);

    // Tangent arrow angle matches atan2(dy, dx) of travel tangent (reversed for b_to_a).
    const t = model.reverse ? 0 : 1;
    const tan = tangentAt(model.route, t);
    const expected = model.reverse ? Math.atan2(-tan.y, -tan.x) : Math.atan2(tan.y, tan.x);
    expect(angleDiff(model.arrowAngle, expected)).toBeLessThan(1e-6);
    expect(Math.hypot(model.arrowPoint.x - pointAt(model.route, t).x, model.arrowPoint.y - pointAt(model.route, t).y)).toBeLessThan(1e-6);
  }

  // Endpoint ports touching n1 are all distinct (spread across side middle band).
  const n1Ports: Point[] = [];
  for (const model of models) {
    if (model.fromActorId === "n1") n1Ports.push(model.route.from);
    else if (model.toActorId === "n1") n1Ports.push(model.route.to);
  }
  expect(n1Ports.length).toBeGreaterThanOrEqual(4);
  for (let i = 0; i < n1Ports.length; i += 1) {
    for (let j = i + 1; j < n1Ports.length; j += 1) {
      expect(Math.hypot(n1Ports[i]!.x - n1Ports[j]!.x, n1Ports[i]!.y - n1Ports[j]!.y)).toBeGreaterThan(6);
    }
  }

  // nodeIds filter (仅看需处理 induced subgraph) keeps only pairs whose endpoints are both visible.
  const filtered = buildCollabArcModels({ pairs, rects, nodeIds: ["n4", "n5"] });
  expect(filtered.map((m) => m.pairKey)).toEqual(["n4::n5"]);
});

test("Level 1 model builds 12px orthogonal buses, obstacle-aware internal arcs, external ports and project memory", () => {
  expect(SUB_CANVAS_TRANSITION_MS).toBe(200);
  expect(BUS_CORNER_RADIUS).toBe(12);
  expect(SUB_CANVAS_BUS_STROKE_WIDTH).toBe(1.4);

  const actors: SceneActorIR[] = [
    buildActor("f1", { alias: "alpha", duty: "主线编排", factoryId: "fac-1" }),
    buildActor("f2", { alias: "beta", duty: "远端构建", factoryId: "fac-2", machineId: "mini" }),
    buildActor("f3", { alias: "gamma", duty: "文档校验", factoryId: "fac-3", machineId: "mini" }),
    buildActor("p1", { parentId: "f1", kind: "managed_subagent", role: "pm", title: "界面任务", factoryId: "fac-1" }),
    buildActor("m1", { parentId: "f1", kind: "managed_subagent", role: "mgr", title: "质量核对", factoryId: "fac-1" }),
    buildActor("d1", { parentId: "f1", kind: "managed_subagent", role: "drt", title: "专项修补", factoryId: "fac-1" }),
    buildActor("other-child", { parentId: "f2", kind: "managed_subagent", role: "pm", title: "冒烟脚本" }),
    buildActor("shell-1", { parentId: "f1", kind: "external_hc", role: "external", isShellNoise: true }),
  ];
  const mkPair = (a: string, b: string): SceneExchangePairIR => ({
    pairKey: `${a}::${b}`, actorAId: a, actorBId: b, count: 2, bidirectional: true,
    latestDirection: "a_to_b", latestAtMs: 1, latestKind: "sync", latestSummary: "进度同步", crossSpace: false,
  });
  const facMem: SceneMemoryIR = {
    scope: "factory", factoryId: "fac-1", label: "fac-1", rev: 3, rememberedCount: 5, pendingCount: 1,
    notes: [], candidates: [], liveConnected: true,
  };
  const ir: FactorySceneIR = {
    schemaVersion: 1, generatedAtMs: 1000,
    machines: [{ id: "local", ownerLabel: "本机电脑", rawName: "local", kind: "local", status: "connected" }],
    factories: [{ id: "fac-1", name: "fac-1", activeActorCount: 1, pendingDecisionCount: 0, takingOverCount: 0 }],
    actors,
    exchanges: [mkPair("p1", "m1"), mkPair("f1", "f2"), mkPair("f2", "f3"), mkPair("f1", "m1")],
    decisions: [],
    memories: [
      { scope: "hub", label: "hub", rev: 1, rememberedCount: 2, pendingCount: 0, notes: [], candidates: [], liveConnected: true },
      facMem,
    ],
    summary: { ...EMPTY_SUMMARY, runningActors: 3 },
  };

  expect(subCanvasRootActorId("p1", actors)).toBe("f1");
  expect(subCanvasRootActorId("f1", actors)).toBe("f1");
  expect(subCanvasRootActorId("missing", actors)).toBeNull();
  expect(subCanvasRootActorId("shell-1", actors)).toBeNull();

  const model = buildLevel1Model(ir, "p1", 1016)!;
  expect(model).not.toBeNull();
  expect(model.parent.id).toBe("f1");
  expect(model.children.map((c) => c.id).sort()).toEqual(["d1", "m1", "p1"]);
  expect(model.memory?.memory).toBe(facMem);

  // Orthogonal hierarchy buses vs smooth collaboration arcs, zero card penetration.
  expect(model.buses).toHaveLength(3);
  for (const bus of model.buses) {
    expect(bus.route.kind).toBe("orthogonal_bus");
    for (const [id, card] of Object.entries(model.rects)) {
      if (id === "f1" || id === bus.childId) continue;
      expect(pathIntersectsRect(bus.route, card)).toBe(false);
      expect(pathIntersectsRect(bus.route, expandRect(card, SAFE_MARGIN))).toBe(false);
    }
  }
  expect(model.internalArcs).toHaveLength(1);
  expect(model.internalArcs[0]!.pairKey).toBe("m1::p1");
  expect(model.internalArcs[0]!.route.kind).not.toBe("orthogonal_bus");
  for (const [id, card] of Object.entries(model.rects)) {
    if (id === "m1" || id === "p1") continue;
    expect(pathIntersectsRect(model.internalArcs[0]!.route, expandRect(card, SAFE_MARGIN))).toBe(false);
  }
  // Widen the child-card gap and bow the internal arc downward so arc + count pill stay readable.
  expect(LEVEL1_CHILD_GAP_X).toBeGreaterThanOrEqual(64);
  expect(LEVEL1_INTERNAL_BOW_PX).toBeGreaterThanOrEqual(24);
  const m1Rect = model.layout.children["m1"]!;
  const p1Rect = model.layout.children["p1"]!;
  const gap = Math.abs(m1Rect.x - p1Rect.x) - m1Rect.width;
  expect(gap).toBeGreaterThanOrEqual(LEVEL1_CHILD_GAP_X);
  const arcMid = pointAt(model.internalArcs[0]!.route, 0.5);
  expect(arcMid.y).toBeGreaterThan(m1Rect.y + m1Rect.height / 2 + 12);
  const innerLabelBox = labelRectAt(model.internalArcs[0]!.labelPoint, model.internalArcs[0]!.labelWidth, COLLAB_PILL_HEIGHT);
  expect(model.internalArcs[0]!.labelWidth).toBeGreaterThan(COLLAB_PILL_RESTING_WIDTH);
  for (const card of Object.values(model.rects)) {
    expect(rectsOverlap(innerLabelBox, card)).toBe(false);
  }

  // External ports are exactly the boundary-crossing peers of this team.
  expect(model.externalPorts.map((p) => p.peer.id).sort()).toEqual(["f2"]);
  expect(model.externalPorts[0]!.peerLabel).toBe("@beta");

  // Pure layout never overlaps across cardinalities or compact widths.
  for (const width of [1016, 760, 606, 524, 380, 320]) {
    for (const count of [0, 1, 3, 5, 7]) {
      const ids = Array.from({ length: count }, (_, i) => `kid-${i}`);
      const layout = level1Layout(ids, width);
      const boxes = [layout.memory, layout.parent, layout.ports, ...Object.values(layout.children)];
      for (let i = 0; i < boxes.length; i += 1) {
        for (let j = i + 1; j < boxes.length; j += 1) {
          expect(rectsOverlap(expandRect(boxes[i]!, 10), boxes[j]!)).toBe(false);
        }
      }
    }
  }

  // Narrow stageWidth=524 stacks memory/ports below parent and keeps children/buses clear.
  const narrow = level1Layout(["kid-a", "kid-b"], 524);
  for (const box of [narrow.parent, narrow.memory, narrow.ports]) {
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(524);
  }
  for (const box of [narrow.memory, narrow.ports]) {
    expect(box.y).toBeGreaterThanOrEqual(narrow.parent.y + narrow.parent.height);
  }
  for (const kid of Object.values(narrow.children)) {
    for (const topBox of [narrow.parent, narrow.memory, narrow.ports]) {
      expect(rectsOverlap(kid, topBox)).toBe(false);
    }
  }
  expect(narrow.height).toBeGreaterThan(narrow.ports.y + narrow.ports.height);
});

test("I-000424 Level 1 narrow widths never overlap and buses/arcs clear memory and external-port boxes", () => {
  const actors: SceneActorIR[] = [
    buildActor("f1", { alias: "alpha", duty: "主线编排", factoryId: "fac-1" }),
    ...["pm", "mgr", "drt", "pm", "mgr"].map((role, index) =>
      buildActor(`c${index}`, {
        parentId: "f1",
        kind: "managed_subagent",
        role: role as SceneActorIR["role"],
        title: `子任务 ${index}`,
        factoryId: "fac-1",
      }),
    ),
    ...Array.from({ length: 7 }, (_, index) =>
      buildActor(`peer-${index}`, { alias: `ext${index}`, duty: `外部协作 ${index}`, machineId: "mini" }),
    ),
  ];
  const mkPair = (a: string, b: string): SceneExchangePairIR => ({
    pairKey: `${a}::${b}`, actorAId: a, actorBId: b, count: 2, bidirectional: true,
    latestDirection: "a_to_b", latestAtMs: 1, latestKind: "sync", latestSummary: "同步进度", crossSpace: false,
  });
  const ir: FactorySceneIR = {
    schemaVersion: 1, generatedAtMs: 1000,
    machines: [{ id: "local", ownerLabel: "本机电脑", rawName: "local", kind: "local", status: "connected" }],
    factories: [{ id: "fac-1", name: "fac-1", activeActorCount: 6, pendingDecisionCount: 0, takingOverCount: 0 }],
    actors,
    exchanges: [
      mkPair("c0", "c1"), mkPair("c2", "c3"), mkPair("c1", "c4"),
      ...Array.from({ length: 7 }, (_, index) => mkPair("f1", `peer-${index}`)),
    ],
    decisions: [],
    memories: [{
      scope: "factory", factoryId: "fac-1", label: "fac-1", rev: 2, rememberedCount: 4, pendingCount: 0,
      notes: [], candidates: [], liveConnected: true,
    }],
    summary: { ...EMPTY_SUMMARY, runningActors: 6 },
  };

  for (const width of [520, 606, 780]) {
    const model = buildLevel1Model(ir, "f1", width)!;
    expect(model).not.toBeNull();
    expect(model.memory).not.toBeNull();
    expect(model.externalPorts).toHaveLength(7);
    expect(model.layout.ports.height).toBeGreaterThan(168);
    expect(model.internalArcs.length).toBeGreaterThan(0);

    const sideBoxes = [model.layout.memory, model.layout.ports];
    const boxes = [model.layout.parent, ...sideBoxes, ...Object.values(model.layout.children)];
    for (const box of boxes) {
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
    }
    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        expect(rectsOverlap(expandRect(boxes[i]!, 10), boxes[j]!)).toBe(false);
      }
    }
    if (width < 640) {
      expect(model.layout.memory.y).toBeGreaterThanOrEqual(model.layout.parent.y + model.layout.parent.height);
      expect(model.layout.ports.y).toBeGreaterThanOrEqual(model.layout.memory.y + model.layout.memory.height);
    }

    for (const bus of model.buses) {
      expect(bus.route.kind).toBe("orthogonal_bus");
      for (const sideBox of sideBoxes) {
        expect(pathIntersectsRect(bus.route, sideBox)).toBe(false);
        expect(pathIntersectsRect(bus.route, expandRect(sideBox, SAFE_MARGIN))).toBe(false);
      }
      for (const [id, card] of Object.entries(model.rects)) {
        if (id === model.parent.id || id === bus.childId) continue;
        expect(pathIntersectsRect(bus.route, expandRect(card, SAFE_MARGIN))).toBe(false);
      }
    }
    for (const arc of model.internalArcs) {
      for (const sideBox of sideBoxes) {
        expect(pathIntersectsRect(arc.route, sideBox)).toBe(false);
        expect(pathIntersectsRect(arc.route, expandRect(sideBox, SAFE_MARGIN))).toBe(false);
      }
    }
    for (const count of [0, 1, 3, 5, 7]) {
      const layout = level1Layout(Array.from({ length: count }, (_, i) => `kid-${i}`), width, 7);
      const layoutBoxes = [layout.parent, layout.memory, layout.ports, ...Object.values(layout.children)];
      for (const box of layoutBoxes) {
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(width);
      }
      for (let i = 0; i < layoutBoxes.length; i += 1) {
        for (let j = i + 1; j < layoutBoxes.length; j += 1) {
          expect(rectsOverlap(expandRect(layoutBoxes[i]!, 10), layoutBoxes[j]!)).toBe(false);
        }
      }
    }
  }
});

test("collab arc routing output stays stable across 50ms pulse timer re-renders", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => (app.accessibility("id:scene-cross-zone-edges")?.value ?? "").includes("pairs=5"), { timeout: 15000 });
  const restingBefore = app.accessibility("id:scene-cross-zone-edges")?.value ?? "";
  const pillBoxBefore = app.layout(`id:${collabPillTestID("a-orche::a-taking")}`)!;
  expect(restingBefore).toContain("keys=");

  await app.press("id:btn-emit-exchange");
  await app.waitUntil(() => {
    const text = app.accessibility("id:scene-collab-active-edges")?.value ?? "";
    return text.includes("pulseCount=1") && text.includes("active=a-orche::a-taking");
  }, { timeout: 10000 });

  // Pulse ticks update active keys without rebuilding or moving resting routes/pills.
  const restingAfter = app.accessibility("id:scene-cross-zone-edges")?.value ?? "";
  expect(restingAfter.split("; keys=")[1]).toBe(restingBefore.split("; keys=")[1]);
  expect(restingAfter).toContain("pairs=5");
  const pillBoxAfter = app.layout(`id:${collabPillTestID("a-orche::a-taking")}`)!;
  expect(pillBoxAfter.x + pillBoxAfter.width / 2).toBeCloseTo(pillBoxBefore.x + pillBoxBefore.width / 2, 5);
  expect(pillBoxAfter.y + pillBoxAfter.height / 2).toBeCloseTo(pillBoxBefore.y + pillBoxBefore.height / 2, 5);
});

test("Level 1 sub-canvas enters via capsule, renders buses/arcs/memory/ports and exits via breadcrumb and Esc", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => (app.accessibility("id:scene-cross-zone-edges")?.value ?? "").includes("pairs=5"), { timeout: 15000 });

  await app.press("id:scene-subteam-pill-a-orche");
  await app.waitUntil(() => app.shows("id:scene-subcanvas-breadcrumb") && app.shows("id:scene-subcanvas-stage"), { timeout: 10000 });
  await app.waitUntil(() => (app.accessibility("id:scene-dashboard")?.value ?? "").includes("level=1; sub=a-orche"), { timeout: 5000 });

  const enterEntries = app.texts("id:action-log").join(" ").split("|").filter((entry) => entry === "enter-sub-canvas:a-orche");
  expect(enterEntries).toHaveLength(1);
  expect(app.accessibility("id:scene-dashboard")?.value).toContain("transitionMs=200");

  // Single return breadcrumb 全局画布 › @factory; no second back button, Level 0 zones and arcs unmounted.
  expect(app.accessibility("id:scene-subcanvas-breadcrumb")?.label).toBe("全局画布 › @factory");
  const crumbText = app.texts("id:scene-subcanvas-breadcrumb").join(" ");
  for (const piece of ["全局画布", "›", "@factory"]) expect(crumbText).toContain(piece);
  expect(app.shows("id:scene-crumb-global")).toBe(true);
  expect(app.count("id:scene-subcanvas-back")).toBe(0);
  expect(app.count("id:scene-zones-grid")).toBe(0);
  expect(app.count("id:scene-loc-filters")).toBe(0);
  expect(app.count("id:scene-cross-zone-edges")).toBe(0);
  expect(app.count("id:scene-actor-a-mind")).toBe(0);

  // Parent Foreman, child process cards and frame label.
  expect(app.shows("id:scene-actor-a-orche")).toBe(true);
  for (const id of ["a-worker", "a-blocked", "a-verify"]) expect(app.shows(`id:scene-actor-${id}`)).toBe(true);
  expect(app.texts("id:scene-subcanvas-frame-label").join(" ")).toContain("@factory 专属子画布 · 本机电脑");

  // Orthogonal 12px edge-strong hierarchy buses under cards.
  const hierarchyValue = app.accessibility("id:scene-subcanvas-hierarchy-edges")?.value ?? "";
  expect(hierarchyValue).toContain(`kind=orthogonal_bus; radius=${BUS_CORNER_RADIUS}`);
  expect(hierarchyValue).toContain("color=edge-strong");
  expect(hierarchyValue).toContain("buses=3");
  const stageNode = findLayoutNode(app.layoutTree(), "scene-subcanvas-stage")!;
  const hierIdx = stageNode.children.findIndex((node) => node.testID === "scene-subcanvas-hierarchy-edges");
  const cardIdx = stageNode.children.findIndex((node) => node.testID === "scene-actor-a-orche");
  expect(hierIdx).toBeGreaterThanOrEqual(0);
  expect(cardIdx).toBeGreaterThan(hierIdx);

  // Project 偏好与经验 memory card moved into Level 1.
  expect(app.shows("id:scene-memory-select-f-1")).toBe(true);
  expect(app.texts("id:scene-subcanvas-memory-slot").join(" ")).toContain("项目偏好与经验");

  // Internal PM⇄MGR smooth arcs and clickable count capsule opening exchange flow.
  const internalValue = app.accessibility("id:scene-subcanvas-internal-edges")?.value ?? "";
  expect(internalValue).toContain("kind=smooth_arc");
  expect(internalValue).toContain("dash=4 4");
  expect(internalValue).toContain("pairs=1");
  expect(internalValue).toContain("a-blocked::a-worker");
  const innerPillId = `id:${collabPillTestID("a-blocked::a-worker")}`;
  expect(app.shows(innerPillId)).toBe(true);
  const innerRestingText = app.texts(innerPillId).join(" ").trim();
  expect(innerRestingText).toBe("3");
  expect(innerRestingText).not.toContain("⇄");
  expect(innerRestingText).not.toContain("→");
  expect(app.accessibility(innerPillId)?.value).toBe("resting");
  expect(app.count("id:scene-collab-topic-a-blocked-a-worker")).toBe(0);
  const stageBox = app.layout("id:scene-subcanvas-stage")!;
  const childCardsAtRuntime: Rect[] = ["a-worker", "a-blocked", "a-verify"].map((id) => worldRect(app, `scene-actor-${id}`, stageBox));
  childCardsAtRuntime.sort((a, b) => a.x - b.x);
  expect(childCardsAtRuntime[1]!.x - (childCardsAtRuntime[0]!.x + childCardsAtRuntime[0]!.width))
    .toBeGreaterThanOrEqual(LEVEL1_CHILD_GAP_X - 1);
  await app.press(innerPillId);
  await app.waitUntil(() => app.texts("id:action-log").join("\n").includes("select-exchange:a-blocked::a-worker"), { timeout: 5000 });
  await app.waitUntil(() => app.shows("id:scene-collab-topic-a-blocked-a-worker"), { timeout: 5000 });
  expect(app.accessibility(innerPillId)?.value).toBe("active");
  expect(app.texts("id:scene-collab-topic-a-blocked-a-worker").join(" ")).toContain("⇄ 配色方案核验同步");
  const expandedInnerPill = app.layout(innerPillId)!;
  for (const id of ["a-worker", "a-blocked", "a-verify", "a-orche"]) {
    expect(rectsOverlap(expandedInnerPill, app.layout(`id:scene-actor-${id}`)!)).toBe(false);
  }

  // Whole external port chip opens onSelectExchange without leaving the sub-canvas; no jump button.
  expect(app.shows("id:scene-external-ports")).toBe(true);
  for (const peer of ["a-mind", "a-mini", "a-taking"]) expect(app.shows(`id:scene-ext-port-${peer}`)).toBe(true);
  for (const child of ["a-worker", "a-blocked", "a-verify"]) expect(app.count(`id:scene-ext-port-${child}`)).toBe(0);
  for (const peer of ["a-mind", "a-mini", "a-taking"]) expect(app.count(`id:scene-ext-jump-${peer}`)).toBe(0);
  await app.press("id:scene-ext-port-a-mind");
  await app.waitUntil(() => app.texts("id:action-log").join("\n").includes("select-exchange:a-mind::a-orche"), { timeout: 5000 });
  expect(app.texts("id:scene-crumb-current").join("")).toContain("@factory");

  // Return to Level 0 and double-click @mindcore: empty sub-team carries its own memory and ports.
  await app.press("id:scene-crumb-global");
  await app.waitUntil(() => app.shows("id:scene-zones-grid") && app.count("id:scene-subcanvas-breadcrumb") === 0, { timeout: 10000 });
  await app.press("id:scene-actor-select-a-mind", { position: { x: 30, y: 18 } });
  await app.press("id:scene-actor-select-a-mind", { position: { x: 30, y: 18 } });
  await app.waitUntil(() => app.texts("id:scene-crumb-current").join("").includes("@mindcore"), { timeout: 10000 });
  expect(app.accessibility("id:scene-dashboard")?.value).toContain("sub=a-mind");
  expect(app.texts("id:action-log").join(" ")).toContain("enter-sub-canvas:a-mind");
  expect(app.shows("id:scene-subcanvas-empty")).toBe(true);
  expect(app.shows("id:scene-subcanvas-empty-at")).toBe(true);
  expect(app.texts("id:scene-subcanvas-empty-at").join("")).toContain("向 @mindcore 派活");
  await app.press("id:scene-subcanvas-empty-at");
  await app.waitUntil(() => app.texts("id:action-log").join("\n").includes("quick-at:a-mind"), { timeout: 5000 });
  expect(app.shows("id:scene-ext-port-a-orche")).toBe(true);

  // Level 1 copy obeys LAYER1_BANNED and R-COPY-MINIMAL forbidden terms.
  await app.press("id:scene-crumb-global");
  await app.waitUntil(() => app.shows("id:scene-zones-grid") && app.count("id:scene-subcanvas-breadcrumb") === 0, { timeout: 10000 });
  await app.press("id:scene-subteam-pill-a-orche");
  await app.waitUntil(() => app.shows("id:scene-subcanvas-breadcrumb"), { timeout: 10000 });
  const level1Body = app.texts("id:scene-dashboard").join("\n");
  for (const banned of LAYER1_BANNED) expect(level1Body).not.toContain(banned);
  for (const forbidden of ["大脑", "Foreman 脑", "DesignMe"]) expect(level1Body).not.toContain(forbidden);

  // Esc returns to Level 0 and emits onExitSubCanvas.
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.shows("id:scene-zones-grid") && app.count("id:scene-subcanvas-breadcrumb") === 0, { timeout: 10000 });
  expect(app.accessibility("id:scene-dashboard")?.value).toContain("level=0");
  expect(app.texts("id:action-log").join(" ")).toContain("exit-sub-canvas");
});

test("Level 1 double-click enters Foreman sub-canvas, reduced motion skips zoom and SceneRenderActions controls entry/exit", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => (app.accessibility("id:scene-cross-zone-edges")?.value ?? "").includes("pairs=5"), { timeout: 15000 });
  if (app.accessibility("id:scene-toggle-reduce-motion")?.selected !== false) {
    await app.press("id:scene-toggle-reduce-motion");
  }

  // Double-click on Foreman card body (not sub-team capsule) drills into that actor's Level 1.
  await app.press("id:scene-actor-select-a-hub", { position: { x: 30, y: 18 } });
  await app.press("id:scene-actor-select-a-hub", { position: { x: 30, y: 18 } });
  await app.waitUntil(() => app.shows("id:scene-subcanvas-breadcrumb") && app.texts("id:scene-crumb-current").join("").includes("@harness"), { timeout: 10000 });
  expect(app.accessibility("id:scene-dashboard")?.value).toContain("sub=a-hub");
  expect(app.texts("id:action-log").join(" ")).toContain("enter-sub-canvas:a-hub");
  expect(app.shows("id:scene-actor-a-hub")).toBe(true);
  expect(app.shows("id:scene-subcanvas-empty")).toBe(true);
  expect(app.shows("id:scene-subcanvas-empty-at")).toBe(true);
  expect(app.texts("id:scene-subcanvas-empty-at").join("")).toContain("向 @harness 派活");
  expect(app.shows("id:scene-ext-port-a-taking")).toBe(true);
  expect(app.shows("id:scene-ext-port-a-mini")).toBe(true);

  // Breadcrumb returns to Level 0; second double-click then Esc returns.
  await app.press("id:scene-crumb-global");
  await app.waitUntil(() => app.shows("id:scene-zones-grid") && app.count("id:scene-subcanvas-breadcrumb") === 0, { timeout: 10000 });
  await app.press("id:scene-actor-select-a-hub", { position: { x: 30, y: 18 } });
  await app.press("id:scene-actor-select-a-hub", { position: { x: 30, y: 18 } });
  await app.waitUntil(() => app.shows("id:scene-subcanvas-breadcrumb") && app.texts("id:scene-crumb-current").join("").includes("@harness"), { timeout: 10000 });
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.shows("id:scene-zones-grid") && app.count("id:scene-subcanvas-breadcrumb") === 0, { timeout: 10000 });

  // Reduced motion: enter/exit transitions land immediately with transitionMs=0.
  await app.press("id:scene-toggle-reduce-motion");
  expect(app.accessibility("id:scene-toggle-reduce-motion")?.selected).toBe(true);
  await app.press("id:scene-subteam-pill-a-mini");
  await app.waitUntil(() => app.shows("id:scene-subcanvas-stage") && (app.accessibility("id:scene-dashboard")?.value ?? "").includes("sub=a-mini"), { timeout: 10000 });
  expect(app.accessibility("id:scene-dashboard")?.value).toContain("transitionMs=0");
  expect(app.accessibility("id:scene-dashboard")?.value).toContain("reduceMotion=1");
  expect(app.shows("id:scene-memory-select-f-2")).toBe(true);
  expect(app.shows("id:scene-actor-a-done")).toBe(true);

  // Sub-canvas survives a parent .render(...) re-invocation (detailMode toggle remount).
  await app.press("id:btn-detail-mode");
  await app.waitUntil(() => app.shows("id:scene-actor-expert-a-done"), { timeout: 10000 });
  expect(app.shows("id:scene-subcanvas-stage")).toBe(true);
  expect(app.accessibility("id:scene-dashboard")?.value).toContain("sub=a-mini");
  await app.press("id:btn-detail-mode");
  await app.waitUntil(() => app.count("id:scene-actor-expert-a-done") === 0, { timeout: 10000 });

  // Host-driven control via SceneRenderActions.subCanvasActorId.
  await app.press("id:btn-controlled-enter-sub");
  await app.waitUntil(() => app.shows("id:scene-subcanvas-stage") && (app.accessibility("id:scene-dashboard")?.value ?? "").includes("sub=a-mind"), { timeout: 10000 });
  await app.press("id:btn-controlled-exit-sub");
  await app.waitUntil(() => app.shows("id:scene-zones-grid") && app.count("id:scene-subcanvas-breadcrumb") === 0, { timeout: 10000 });
});

function cardOverlaps(box: Rect, cards: Readonly<Record<string, Rect>>): string[] {
  return Object.entries(cards)
    .filter(([, card]) => rectsOverlap(box, card))
    .map(([id]) => id);
}

function onFacingEdge(point: Point, card: Rect, side: "left" | "right" | "top" | "bottom"): boolean {
  const tol = 0.75;
  const inBand = (value: number, start: number, size: number) =>
    value >= start + size * PORT_SPREAD_MIN - tol && value <= start + size * PORT_SPREAD_MAX + tol;
  if (side === "left") return Math.abs(point.x - card.x) <= tol && inBand(point.y, card.y, card.height);
  if (side === "right") return Math.abs(point.x - (card.x + card.width)) <= tol && inBand(point.y, card.y, card.height);
  if (side === "top") return Math.abs(point.y - card.y) <= tol && inBand(point.x, card.x, card.width);
  return Math.abs(point.y - (card.y + card.height)) <= tol && inBand(point.x, card.x, card.width);
}

function worldRect(app: App, testID: string, origin: { readonly x: number; readonly y: number }): Rect {
  const box = app.layout(`id:${testID}`);
  expect(box).not.toBeNull();
  return { x: box!.x - origin.x, y: box!.y - origin.y, width: box!.width, height: box!.height };
}

function populatedPairs(): readonly SceneExchangePairIR[] {
  const pair = (
    actorAId: string,
    actorBId: string,
    count: number,
    bidirectional: boolean,
    latestDirection: "a_to_b" | "b_to_a",
    latestSummary: string,
    crossSpace: boolean,
  ): SceneExchangePairIR => ({
    pairKey: collabPairKey(actorAId, actorBId),
    actorAId,
    actorBId,
    count,
    bidirectional,
    latestDirection,
    latestAtMs: 1,
    latestKind: "sync",
    latestSummary,
    crossSpace,
  });
  return [
    pair("a-mind", "a-orche", 4, true, "a_to_b", "检索快照进度同步", false),
    pair("a-mini", "a-orche", 3, false, "b_to_a", "构建冒烟任务派发", true),
    pair("a-hub", "a-taking", 2, true, "a_to_b", "中继心跳结论回报", true),
    pair("a-orche", "a-taking", 5, true, "a_to_b", "异常接管协作同步", true),
    pair("a-hub", "a-mini", 1, false, "a_to_b", "远端心跳备忘", true),
  ];
}

test("populated multi-machine fixture keeps labels clear of all cards and endpoints on facing-edge ports", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.setViewport(1440, 960);
  await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 15000 });
  await app.waitUntil(() => (app.accessibility("id:scene-cross-zone-edges")?.value ?? "").includes("pairs=5"), { timeout: 10000 });
  for (const key of PAIR_KEYS) {
    await app.waitUntil(() => app.shows(`id:${collabPillTestID(key)}`), { timeout: 10000 });
  }
  const world = app.layout("id:scene-canvas-world")!;
  const cards: Record<string, Rect> = {};
  for (const id of FOREMAN_IDS) {
    cards[id] = worldRect(app, `scene-actor-${id}`, world);
  }
  const models = buildCollabArcModels({
    pairs: populatedPairs(),
    rects: cards,
    nodeIds: Object.keys(cards),
  });
  expect(models.map((model) => model.pairKey).sort()).toEqual([...PAIR_KEYS].sort());

  const labelBoxes: Rect[] = [];
  const renderedPillBoxes: Rect[] = [];
  let labelCardIntersections = 0;
  for (const model of models) {
    const fromCard = cards[model.fromActorId]!;
    const toCard = cards[model.toActorId]!;
    const facing = chooseFacingPorts(fromCard, toCard);
    expect(onFacingEdge(model.route.from, fromCard, facing.fromSide)).toBe(true);
    expect(onFacingEdge(model.route.to, toCard, facing.toSide)).toBe(true);
    for (const [id, card] of Object.entries(cards)) {
      if (id === model.fromActorId || id === model.toActorId) continue;
      expect(pathIntersectsRect(model.route, expandRect(card, SAFE_MARGIN))).toBe(false);
    }

    const labelBox = labelRectAt(model.labelPoint, model.labelWidth, COLLAB_PILL_HEIGHT);
    const overlaps = cardOverlaps(labelBox, cards);
    labelCardIntersections += overlaps.length;
    expect(overlaps).toEqual([]);
    for (const other of labelBoxes) expect(rectsOverlap(labelBox, other)).toBe(false);
    labelBoxes.push(labelBox);

    const renderedPill = worldRect(app, collabPillTestID(model.pairKey), world);
    expect(cardOverlaps(renderedPill, cards)).toEqual([]);
    for (const other of renderedPillBoxes) expect(rectsOverlap(renderedPill, other)).toBe(false);
    renderedPillBoxes.push(renderedPill);
    const pillCenter = { x: renderedPill.x + renderedPill.width / 2, y: renderedPill.y + renderedPill.height / 2 };
    expect(Math.hypot(pillCenter.x - model.labelPoint.x, pillCenter.y - model.labelPoint.y)).toBeLessThan(2);
  }
  expect(labelCardIntersections).toBe(0);

  // Level 1 internal arc label sits fully inside a gap between child cards (not clipped or covered).
  await app.press("id:scene-subteam-pill-a-orche");
  await app.waitUntil(() => app.shows("id:scene-subcanvas-stage"), { timeout: 10000 });
  const innerPillId = collabPillTestID("a-blocked::a-worker");
  await app.waitUntil(() => app.shows(`id:${innerPillId}`), { timeout: 10000 });
  const stage = app.layout("id:scene-subcanvas-stage")!;
  const childCards: Record<string, Rect> = {};
  for (const id of ["a-worker", "a-blocked", "a-verify"]) {
    childCards[id] = worldRect(app, `scene-actor-${id}`, stage);
  }
  const innerPair: SceneExchangePairIR = {
    pairKey: "a-blocked::a-worker",
    actorAId: "a-blocked",
    actorBId: "a-worker",
    count: 3,
    bidirectional: true,
    latestDirection: "a_to_b",
    latestAtMs: 1,
    latestKind: "verdict",
    latestSummary: "配色方案核验同步",
    crossSpace: false,
  };
  const innerModels = buildCollabArcModels({
    pairs: [innerPair],
    rects: childCards,
    nodeIds: Object.keys(childCards),
    bowDown: LEVEL1_INTERNAL_BOW_PX,
  });
  expect(innerModels).toHaveLength(1);
  const innerModel = innerModels[0]!;
  const innerFacing = chooseFacingPorts(childCards["a-blocked"]!, childCards["a-worker"]!);
  expect(onFacingEdge(innerModel.route.from, childCards["a-blocked"]!, innerFacing.fromSide)).toBe(true);
  expect(onFacingEdge(innerModel.route.to, childCards["a-worker"]!, innerFacing.toSide)).toBe(true);
  expect(pathIntersectsRect(innerModel.route, expandRect(childCards["a-verify"]!, SAFE_MARGIN))).toBe(false);
  const cardMidY = childCards["a-blocked"]!.y + childCards["a-blocked"]!.height / 2;
  expect(pointAt(innerModel.route, 0.5).y).toBeGreaterThan(cardMidY + 12);
  expect(cardOverlaps(labelRectAt(innerModel.labelPoint, COLLAB_PILL_RESTING_WIDTH, COLLAB_PILL_HEIGHT), childCards)).toEqual([]);
  const innerPill = worldRect(app, innerPillId, stage);
  expect(cardOverlaps(innerPill, childCards)).toEqual([]);
  expect(app.texts(`id:${innerPillId}`).join(" ")).toContain("3");
  const sortedChildCards = Object.values(childCards).sort((a, b) => a.x - b.x);
  expect(sortedChildCards[1]!.x - (sortedChildCards[0]!.x + sortedChildCards[0]!.width)).toBeGreaterThanOrEqual(LEVEL1_CHILD_GAP_X - 1);
  expect(innerPill.x).toBeGreaterThanOrEqual(0);
  expect(innerPill.y).toBeGreaterThanOrEqual(0);
  expect(innerPill.x + innerPill.width).toBeLessThanOrEqual(stage.width);
  expect(innerPill.y + innerPill.height).toBeLessThanOrEqual(stage.height);
});

test("Level 0 project cards render repos and harnessSummary only from IR fields without fabrication", () => {
  const ir: FactorySceneIR = {
    schemaVersion: 1,
    generatedAtMs: 1_000_000,
    machines: [],
    factories: [
      {
        id: "p-full", name: "全量项目", activeActorCount: 0, pendingDecisionCount: 0, takingOverCount: 0,
        repos: [
          { repoHandle: "r-core", displayName: "core-app", defaultBranch: "main" },
          { repoHandle: "r-docs", displayName: "docs-site", defaultBranch: "main" },
        ],
        harnessSummary: {
          activeWorkflows: 3, pendingBundleCount: 1, pendingDecisionCount: 2,
          updatedAtMs: 999_000, source: "snapshot",
        },
      },
      {
        id: "p-repos", name: "仅目录项目", activeActorCount: 0, pendingDecisionCount: 0, takingOverCount: 0,
        repos: [{ repoHandle: "r-web", displayName: "web-app", defaultBranch: "dev" }],
      },
      { id: "p-bare", name: "无扩展项目", activeActorCount: 0, pendingDecisionCount: 0, takingOverCount: 0 },
    ],
    actors: [
      buildActor("o-1", { factoryId: "p-full", kind: "managed_orche", role: "orche" }),
      buildActor("o-2", { factoryId: "p-full", kind: "external_hc", role: "orche", adoptionMode: "adopted_external" }),
      buildActor("c-1", { factoryId: "p-full", kind: "managed_subagent", role: "pm" }),
      buildActor("o-3", { factoryId: "p-bare", kind: "managed_orche", role: "orche" }),
    ],
    exchanges: [], recentExchanges: [], decisions: [], memories: [], summary: EMPTY_SUMMARY,
  };

  const cards = buildLevel0ProjectCards(ir);
  expect(cards.map((card) => card.factoryId)).toEqual(["p-full", "p-repos"]);
  expect(cards[0]).toEqual({
    factoryId: "p-full",
    name: "全量项目",
    repoCount: 2,
    repoNames: ["core-app", "docs-site"],
    orchestratorCount: 2,
    harness: { activeWorkflows: 3, pendingBundleCount: 1, pendingDecisionCount: 2 },
  });
  expect(cards[1]!.repoCount).toBe(1);
  expect(cards[1]!.repoNames).toEqual(["web-app"]);
  expect(cards[1]!.harness).toBeNull();
  expect(buildLevel0ProjectCards(ir, new Set(["p-bare"]))).toEqual([]);
});

test("project cards and node cards surface PR links only from IR prRef/previewUrl", () => {
  expect(prLinkDisplayLabel("#7", undefined)).toBe("PR #7");
  expect(prLinkDisplayLabel("https://github.com/o/r/pull/7", undefined)).toBe("打开 PR 链接");
  expect(prLinkDisplayLabel("", "http://127.0.0.1:4173/x")).toBe("打开在线预览");
  expect(prLinkDisplayLabel(undefined, undefined)).toBeNull();

  const ir: FactorySceneIR = {
    schemaVersion: 1,
    generatedAtMs: 2_000_000,
    machines: [],
    factories: [
      {
        id: "fp", name: "带 PR 项目", activeActorCount: 2, pendingDecisionCount: 0, takingOverCount: 0,
        harnessSummary: {
          activeWorkflows: 2, pendingBundleCount: 3, pendingDecisionCount: 1,
          updatedAtMs: 1_999_000, source: "snapshot",
        },
      },
      {
        id: "fn", name: "无 PR 项目", activeActorCount: 1, pendingDecisionCount: 0, takingOverCount: 0,
        harnessSummary: {
          activeWorkflows: 1, pendingBundleCount: 0, pendingDecisionCount: 0,
          updatedAtMs: 1_999_000, source: "fallback",
        },
      },
    ],
    actors: [
      buildActor("po1", { factoryId: "fp", kind: "managed_orche", role: "orche", prRef: "#88" }),
      buildActor("po2", { factoryId: "fp", kind: "managed_orche", role: "orche", prRef: "#88" }),
      buildActor("po3", { factoryId: "fp", kind: "managed_orche", role: "orche", previewUrl: "http://127.0.0.1:4000/pr" }),
      buildActor("no1", { factoryId: "fn", kind: "managed_orche", role: "orche" }),
    ],
    exchanges: [], recentExchanges: [], decisions: [], memories: [], summary: EMPTY_SUMMARY,
  };
  const cards = buildLevel0ProjectCards(ir);
  expect(cards[0]!.harness).toEqual({ activeWorkflows: 2, pendingBundleCount: 3, pendingDecisionCount: 1 });
  expect(cards[0]!.prLinks).toEqual([
    { label: "PR #88", prRef: "#88" },
    { label: "打开在线预览", prRef: "http://127.0.0.1:4000/pr", previewUrl: "http://127.0.0.1:4000/pr" },
  ]);
  expect("prLinks" in cards[1]!).toBe(false);
});

test("node card PR button opens existing preview deep link and stays absent without PR fields", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:scene-actor-pr-a-orche"), { timeout: 15000 });
  expect(app.shows("id:scene-actor-pr-a-worker")).toBe(false);
  expect(app.texts("id:scene-actor-pr-a-orche").join("")).toContain("PR-42");

  await app.press("id:scene-actor-pr-a-orche");
  await app.waitUntil(
    () => app.texts("id:action-log").join(" ").includes("preview:http://127.0.0.1:4173/orche"),
    { timeout: 10000 },
  );
  const log = app.texts("id:action-log").join(" ");
  expect(log).toContain("preview:http://127.0.0.1:4173/orche");
  expect(log).not.toContain("select-actor:a-orche");
});
