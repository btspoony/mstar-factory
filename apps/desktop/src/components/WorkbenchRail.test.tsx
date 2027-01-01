import { expect, open, test } from "nsh/test";
import {
  WORKBENCH_RAIL_MODULES,
  WORKBENCH_RAIL_PET_ITEM,
  WORKBENCH_RAIL_SETTINGS_ITEM,
} from "./WorkbenchRail";

const ENTRY = "./ForemanConsole.test-entry.tsx";
const WIDE = { platform: "macos", width: 1360, height: 860 } as const;
const NARROW = { platform: "macos", width: 720, height: 560 } as const;

async function openConsole(size: { platform: "macos"; width: number; height: number } = WIDE) {
  const app = await open(ENTRY, size);
  await app.waitUntil(() => app.shows("id:workbench-rail") && app.shows("id:workbench-topbar") && app.shows("id:scene-dashboard"), { timeout: 15000 });
  return app;
}

test("rail icon specs define 5 primary modules + 2 tools with pure vector strokes in 1.5-1.75px", () => {
  expect(WORKBENCH_RAIL_MODULES.map((item) => item.id)).toEqual([
    "canvas",
    "repos",
    "memory",
    "team",
    "list",
  ]);
  expect(WORKBENCH_RAIL_MODULES.map((item) => item.label)).toEqual([
    "全局画布",
    "项目与仓库",
    "记忆与经验",
    "团队分工",
    "清单视图",
  ]);
  expect(WORKBENCH_RAIL_PET_ITEM.id).toBe("pet");
  expect(WORKBENCH_RAIL_SETTINGS_ITEM.id).toBe("settings");
  for (const item of [
    ...WORKBENCH_RAIL_MODULES,
    WORKBENCH_RAIL_PET_ITEM,
    WORKBENCH_RAIL_SETTINGS_ITEM,
  ]) {
    expect(item.shapes.length).toBeGreaterThan(0);
    for (const shape of item.shapes) {
      expect(shape.d.length).toBeGreaterThan(10);
      if (!shape.fill) {
        expect(shape.width).toBeGreaterThanOrEqual(1.5);
        expect(shape.width).toBeLessThanOrEqual(1.75);
      }
    }
  }
});

test("56px pure-icon rail renders ordered groups, active bar, labels, and hover Tooltip", async () => {
  const app = await openConsole();
  const rail = app.layout("id:workbench-rail");
  expect(rail).not.toBeNull();
  expect(rail!.x).toBe(0);
  expect(rail!.width).toBe(56);
  expect(rail!.height).toBeGreaterThan(700);
  const brand = app.layout("id:rail-brand-mark");
  expect(brand).not.toBeNull();
  expect(brand!.width).toBe(32);
  expect(brand!.height).toBe(32);
  expect(brand!.y).toBeLessThan(app.layout("id:rail-item-canvas")!.y);
  expect(app.accessibility("id:rail-brand-mark")).toMatchObject({ label: "Morning Star Factory" });

  const primaryIds = ["canvas", "repos", "memory", "team", "list"] as const;
  let prevY = -1;
  for (const id of primaryIds) {
    const box = app.layout(`id:rail-item-${id}`);
    expect(box).not.toBeNull();
    expect(box!.width).toBe(40);
    expect(box!.height).toBe(38);
    expect(box!.y).toBeGreaterThan(prevY);
    expect(app.shows(`id:rail-icon-${id}`)).toBe(true);
    prevY = box!.y;
  }
  const petBox = app.layout("id:rail-item-pet");
  const settingsBox = app.layout("id:rail-item-settings");
  expect(petBox).not.toBeNull();
  expect(settingsBox).not.toBeNull();
  expect(settingsBox!.y).toBeGreaterThan(petBox!.y);
  expect(petBox!.y).toBeGreaterThan(app.layout("id:rail-divider")!.y - 20);

  // Pure-icon rail has no permanent text labels before tooltip/badge state.
  expect(app.texts("id:workbench-rail").join("")).toBe("");
  expect(app.accessibility("id:rail-item-canvas")).toMatchObject({
    label: "全局画布",
    selected: true,
  });
  expect(app.accessibility("id:rail-item-repos")).toMatchObject({
    label: "项目与仓库",
    selected: false,
  });
  expect(app.accessibility("id:rail-item-pet")?.label).toBe("桌宠");
  expect(app.accessibility("id:rail-item-settings")?.label).toBe("偏好设置");
  expect(app.shows("id:rail-active-bar-canvas")).toBe(true);
  expect(app.shows("id:rail-active-bar-repos")).toBe(false);

  await app.hover("id:rail-item-repos");
  await app.waitUntil(() => app.shows("id:rail-tooltip-repos") || app.texts().includes("项目与仓库"), { timeout: 5000 });

  // Pet entry stays discoverable through its label and tooltip.
  await app.hover("id:rail-item-pet");
  await app.waitUntil(() => app.shows("id:rail-tooltip-pet") || app.texts().includes("桌宠"), { timeout: 5000 });
});

test("rail selection switches modules, updates active highlight, and toggles pet popover", async () => {
  const app = await openConsole();
  await app.press("id:rail-item-repos");
  await app.waitUntil(() => app.shows("id:repo-mount-panel"), { timeout: 10000 });
  expect(app.accessibility("id:rail-item-repos")).toMatchObject({ selected: true });
  expect(app.shows("id:rail-active-bar-repos")).toBe(true);
  expect(app.shows("id:rail-active-bar-canvas")).toBe(false);
  expect(app.texts("id:console-header-title")).toEqual(["项目与仓库"]);

  await app.press("id:repo-panel-close");
  await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 10000 });
  expect(app.accessibility("id:rail-item-canvas")).toMatchObject({ selected: true });

  await app.press("id:rail-item-pet");
  await app.waitUntil(() => app.shows("id:pet-popover"), { timeout: 10000 });
  expect(app.accessibility("id:rail-item-pet")).toMatchObject({ selected: true, label: "桌宠" });
  expect(app.texts("id:pet-popover").join("\n")).toContain("桌宠状态");
  expect(app.texts("id:pet-popover-status").join("")).toMatch(/^\d+ 项待定 · \d+ 项进行$/);
  expect(app.texts("id:probe-pet-visible").join("")).toBe("petVisible:true");
  expect(app.shows("id:pet-popover-toggle")).toBe(true);
  expect(app.texts("id:pet-popover-window-state").join("")).toContain("显示中");
  await app.press("id:pet-popover-toggle");
  await app.waitUntil(() => app.texts("id:probe-pet-visible").join("") === "petVisible:false", { timeout: 10000 });
  expect(app.texts("id:pet-popover-window-state").join("")).toContain("已隐藏");
  await app.press("id:pet-popover-toggle");
  await app.waitUntil(() => app.texts("id:probe-pet-visible").join("") === "petVisible:true", { timeout: 10000 });

  // Esc closes the pet popover and clears the rail active state.
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:pet-popover"), { timeout: 10000 });
  expect(app.accessibility("id:rail-item-pet")).toMatchObject({ selected: false });

  await app.press("id:rail-item-pet");
  await app.waitUntil(() => app.shows("id:pet-popover"), { timeout: 10000 });
  await app.press("id:pet-popover-close");
  await app.waitUntil(() => !app.shows("id:pet-popover"), { timeout: 10000 });

  await app.press("id:rail-item-settings");
  await app.waitUntil(() => app.shows("id:hub-settings-view"), { timeout: 10000 });
  expect(app.texts("id:console-header-title")).toEqual(["偏好设置"]);
  expect(app.accessibility("id:rail-item-settings")).toMatchObject({ selected: true });
  // Settings stay in-shell: the workbench chrome remains mounted, never a full-screen hull.
  expect(app.shows("id:workbench-rail")).toBe(true);
  expect(app.shows("id:workbench-topbar")).toBe(true);
  expect(app.shows("id:settings-view")).toBe(false);
  expect(app.shows("id:hub-scroll")).toBe(false);
});

test("decision badge hides at zero and appears with pending decision state", async () => {
  const app = await openConsole();
  expect(app.shows("id:rail-badge-canvas")).toBe(false);

  await app.press("id:new-factory");
  await app.waitUntil(() => app.shows("id:new-factory-input"), { timeout: 10000 });
  await app.paste("id:new-factory-input", { text: "角标工厂" });
  await app.press("id:new-factory-create");
  await app.waitUntil(() => app.shows("id:scene-actor-select-factory-1:wk-1"), { timeout: 10000 });

  await app.paste("id:hub-composer-input", { text: "请处理这条告警" });
  await app.press("id:hub-composer-send");
  await app.waitUntil(() => app.shows("id:rail-badge-canvas"), { timeout: 10000 });
  expect(app.texts("id:rail-badge-canvas").join("")).toBe("1");
  expect(app.shows("id:statusbar-counts")).toBe(false);
  expect(app.texts("id:l2-pending-count").join("")).toContain("1 项待拍板");
});

test("memory badge and memory module reflect real candidates and clear after promote", async () => {
  const app = await openConsole();
  expect(app.shows("id:rail-badge-memory")).toBe(false);

  await app.press("id:harness-mind-hub");
  await app.waitUntil(() => app.shows("id:scene-memory-select-hub-local"), { timeout: 10000 });
  await app.paste("id:hub-composer-input", { text: "记住：发布前先跑单测" });
  await app.press("id:hub-composer-send");
  await app.waitUntil(() => app.shows("id:rail-badge-memory"), { timeout: 15000 });
  expect(app.texts("id:rail-badge-memory").join("")).toBe("1");

  await app.press("id:rail-item-memory");
  await app.waitUntil(() => app.shows("id:memory-module-view"), { timeout: 10000 });
  await app.waitUntil(() => app.texts().some((text) => text.includes("发布前先跑单测")), { timeout: 10000 });
  expect(app.texts("id:console-header-title")).toEqual(["记忆与经验"]);
  await app.press("id:memory-promote-cand-hub-1");
  await app.waitUntil(() => !app.shows("id:rail-badge-memory"), { timeout: 10000 });
});

test("narrow 720px keeps 56px rail and status bar within viewport without horizontal overflow", async () => {
  const app = await openConsole(NARROW);
  expect(app.layout("id:workbench-rail")?.width).toBe(56);
  for (const id of ["workbench-topbar", "workbench-body", "workbench-statusbar"]) {
    const box = app.layout(`id:${id}`);
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(720);
  }
  await app.press("id:toggle-hub-btn");
  await app.waitUntil(() => app.shows("id:assistant-dock"), { timeout: 10000 });
  expect(app.layout("id:workbench-rail")?.width).toBe(56);
  const dock = app.layout("id:assistant-dock");
  expect(dock!.x + dock!.width).toBeLessThanOrEqual(720);
});
