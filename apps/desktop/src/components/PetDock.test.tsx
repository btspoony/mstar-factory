import { expect, open, test } from "nsh/test";
import { createBus } from "../../../../packages/hub/src/bus.ts";
import type { ForemanAlarm } from "../../../../packages/hub/src/foreman-alarms.ts";
import type { PetActivity } from "./PetDock";
import { watchPetActivity } from "../console-state";
import {
  DEFAULT_ASSISTANT_NAME,
  MAX_ASSISTANT_NAME_LENGTH,
  normalizeAssistantName,
} from "../console-state-copy";

// Mounts PetDock in the native-probe harness without mounting the Pet window
// in the production shell before the native VoiceOver and hit-test gates pass.
const PROBE = "../../probes/pet-overlay/App.tsx";
const DESKTOP = { platform: "macos" } as const;
const ENTRY = "./PetDock.test-entry.tsx";
const PET_SIZE = { platform: "macos", width: 64, height: 64 } as const;

async function openProbe() {
  const app = await open(PROBE, DESKTOP);
  await app.waitUntil(() => app.texts().includes("Opens: 0"));
  return app;
}

async function openPetDock() {
  const app = await open(ENTRY, PET_SIZE);
  await app.waitUntil(() => app.shows("id:pet-worker"), { timeout: 15000 });
  return app;
}

test("shows only the onboarding worker as one accessible button", async () => {
  const app = await openProbe();
  const texts = app.texts();
  expect(texts).not.toContain("Morning Star");
  expect(texts.filter((text) => text === "打开控制台")).toHaveLength(0);
  expect(texts.join("\n")).not.toMatch(/shortcut|快捷键/i);

  expect(app.count("id:pet-worker")).toBe(1);
  expect(app.layout("id:pet-worker")).toMatchObject({ width: 64, height: 64, clipped: false });
  expect(app.accessibility("id:pet-worker")).toMatchObject({
    role: "button",
    label: `${DEFAULT_ASSISTANT_NAME}桌宠，点击回到看板并查看待定事项`,
  });
});

test("a press on the worker opens the console and a drag on it does not", async () => {
  const app = await openProbe();

  await app.drag("id:pet-worker", { x: 30, y: 20 });
  await app.wait(150);
  expect(app.texts()).toContain("Opens: 0");

  await app.press("id:pet-worker");
  await app.waitUntil(() => app.texts().includes("Opens: 1"), { timeout: 10000 });
});

test("offers no appearance control, factory, connection or activity claim", async () => {
  const app = await openProbe();
  expect(app.count("id:pet-appearance")).toBe(0);
  expect(app.texts()).not.toContain("外观");
  expect(app.texts().join("\n")).not.toMatch(/factory|connect|online|offline|sync|badge|progress|hub/i);
});

test("idle PetDock shows no badge and a press still opens the console", async () => {
  const app = await openPetDock();
  expect(app.count("id:pet-badge")).toBe(0);
  expect(app.accessibility("id:pet-worker")).toMatchObject({
    role: "button",
    label: `${DEFAULT_ASSISTANT_NAME}桌宠，点击回到看板并查看待定事项`,
  });

  await app.press("id:pet-worker");
  await app.waitUntil(() => app.texts().includes("opens:1"), { timeout: 10000 });
});

test("working PetDock renders no count badge and shows separated working badge", async () => {
  const app = await openPetDock();
  expect(app.count("id:pet-working-badge")).toBe(0);
  await app.press("id:pet-activity-working");
  await app.waitUntil(() => app.shows("id:pet-working-badge"), { timeout: 10000 });
  expect(app.count("id:pet-badge")).toBe(0);
  expect(app.shows("id:pet-worker")).toBe(true);
});

test("PetDock with an active worker count stays 64 x 64, shows worker value and opens on press", async () => {
  const app = await openPetDock();
  await app.press("id:pet-activity-workers");
  await app.waitUntil(() => app.accessibility("id:pet-worker")?.value === "2 个 Worker 运行中", {
    timeout: 10000,
  });
  expect(app.layout("id:pet-worker")).toMatchObject({ width: 64, height: 64, clipped: false });
  expect(app.count("id:pet-badge")).toBe(0);
  await app.press("id:pet-worker");
  await app.waitUntil(() => app.texts().includes("opens:1"), { timeout: 10000 });
});

test("needs-attention PetDock renders pet-badge with the count and clears it on idle", async () => {
  const app = await openPetDock();
  await app.press("id:pet-activity-needs-attention");
  await app.waitUntil(() => app.shows("id:pet-badge"), { timeout: 10000 });
  expect(app.texts()).toContain("3");
  expect(app.accessibility("id:pet-worker")).toMatchObject({
    role: "button",
    label: "小星桌宠，点击回到看板并查看待定事项",
    value: "3 项待拍板 · CI 缓存交付",
  });

  await app.press("id:pet-activity-idle");
  await app.waitUntil(() => app.count("id:pet-badge") === 0, { timeout: 10000 });
  expect(app.shows("id:pet-badge")).toBe(false);
});

test("PetDock maps default activity to cue kinds through default skin without changing 64x64", async () => {
  const app = await openPetDock();

  const drawText = () => app.texts("id:pet-draw-snapshot").join("");
  await app.press("id:pet-enable-skin");
  await app.waitUntil(() => drawText().includes("idle|default|64x64"), { timeout: 10000 });

  await app.press("id:pet-activity-working");
  await app.waitUntil(() => drawText().includes("working|default|64x64"), { timeout: 10000 });

  await app.press("id:pet-activity-needs-attention");
  await app.waitUntil(() => drawText().includes("needs_control|default|64x64"), { timeout: 10000 });
  expect(app.layout("id:pet-worker")).toMatchObject({ width: 64, height: 64, clipped: false });
});

test("PetDock consumes all 6 PetCue kinds with labels and custom theme", async () => {
  const app = await openPetDock();
  await app.press("id:pet-alt-theme");

  const cases = [
    { id: "pet-cue-idle", kind: "idle" },
    { id: "pet-cue-working", kind: "working" },
    { id: "pet-cue-collaborating", kind: "collaborating" },
    { id: "pet-cue-deliverable", kind: "deliverable_ready" },
    { id: "pet-cue-needs-control", kind: "needs_control" },
    { id: "pet-cue-taking-over", kind: "taking_over" },
  ] as const;
  for (const item of cases) {
    await app.press(`id:${item.id}`);
    await app.waitUntil(() => app.texts("id:pet-draw-snapshot").join("").includes(`${item.kind}|sentinel|64x64`), { timeout: 10000 });
  }
});

test("working PetCue drives working badge while activity stays idle", async () => {
  const app = await openPetDock();
  expect(app.count("id:pet-working-badge")).toBe(0);

  await app.press("id:pet-cue-working");
  await app.waitUntil(() => app.shows("id:pet-working-badge"), { timeout: 10000 });
  await app.waitUntil(() => app.texts("id:pet-draw-snapshot").join("").includes("working|default|64x64"), { timeout: 10000 });
  expect(app.count("id:pet-badge")).toBe(0);

  await app.press("id:pet-cue-idle");
  await app.waitUntil(() => app.count("id:pet-working-badge") === 0, { timeout: 10000 });
});

test("working and attention badges coexist at top-left and top-right without overlap", async () => {
  const app = await openPetDock();
  await app.press("id:pet-both-badges");
  await app.waitUntil(() => app.shows("id:pet-badge") && app.shows("id:pet-working-badge"), { timeout: 10000 });

  const attention = app.layout("id:pet-badge");
  const working = app.layout("id:pet-working-badge");
  const worker = app.layout("id:pet-worker");
  expect(attention).not.toBeNull();
  expect(working).not.toBeNull();
  expect(worker).toMatchObject({ width: 64, height: 64 });
  expect(working!.x).toBeLessThan(attention!.x);
  expect(working!.x + working!.width).toBeLessThanOrEqual(attention!.x);
  expect(working!.y + working!.height).toBeLessThanOrEqual(attention!.y + attention!.height);
});

test("PetDock syncs persona name from activity and prop while keeping 64 x 64", async () => {
  const app = await openPetDock();

  await app.press("id:pet-activity-renamed");
  await app.waitUntil(() => app.accessibility("id:pet-worker")?.label === "星仔桌宠，点击回到看板并查看待定事项", { timeout: 10000 });
  expect(app.accessibility("id:pet-worker")?.value).toBe("2 项待拍板 · 权限确认");
  expect(app.layout("id:pet-worker")).toMatchObject({ width: 64, height: 64, clipped: false });
  expect(app.texts()).toContain("2");

  await app.press("id:pet-prop-rename");
  await app.waitUntil(() => app.accessibility("id:pet-worker")?.label === "阿星桌宠，点击回到看板并查看待定事项", { timeout: 10000 });
});

test("PetDock uses the shared assistant name defaults and normalizer", async () => {
  expect(DEFAULT_ASSISTANT_NAME).toBe("小星");
  expect(MAX_ASSISTANT_NAME_LENGTH).toBe(12);
  expect(normalizeAssistantName("   ")).toBeNull();
  expect(normalizeAssistantName("一二三四五六七八九十甲乙丙丁")).toBe("一二三四五六七八九十甲乙");
  const app = await openPetDock();
  expect(app.accessibility("id:pet-worker")).toMatchObject({
    role: "button",
    label: `${DEFAULT_ASSISTANT_NAME}桌宠，点击回到看板并查看待定事项`,
  });
  await app.press("id:pet-prop-rename");
  const normalized = normalizeAssistantName("  阿星  ");
  expect(normalized).toBe("阿星");
  await app.waitUntil(
    () => app.accessibility("id:pet-worker")?.label === `${normalized}桌宠，点击回到看板并查看待定事项`,
    { timeout: 10000 },
  );
});

test("PetDock entry links working, pending and renamed states through one discoverable button", async () => {
  const app = await openPetDock();
  await app.press("id:pet-activity-workers");
  await app.waitUntil(() => app.accessibility("id:pet-worker")?.value === "2 个 Worker 运行中", {
    timeout: 10000,
  });
  expect(app.shows("id:pet-working-badge")).toBe(true);
  expect(app.accessibility("id:pet-worker")).toMatchObject({
    role: "button",
    label: `${DEFAULT_ASSISTANT_NAME}桌宠，点击回到看板并查看待定事项`,
  });

  await app.press("id:pet-activity-renamed");
  await app.waitUntil(() => app.accessibility("id:pet-worker")?.label === "星仔桌宠，点击回到看板并查看待定事项", {
    timeout: 10000,
  });
  expect(app.accessibility("id:pet-worker")?.value).toBe("2 项待拍板 · 权限确认");
  expect(app.shows("id:pet-badge")).toBe(true);
  expect(app.shows("id:pet-working-badge")).toBe(false);
  expect(app.layout("id:pet-worker")).toMatchObject({ width: 64, height: 64, clipped: false });

  await app.press("id:pet-worker");
  await app.waitUntil(() => app.texts().includes("opens:1"), { timeout: 10000 });
});

test("watchPetActivity aggregates openAlarms + outboxL2 + mstarView to count 3 and clears to 0", () => {
  const bus = createBus();
  let alarms: ForemanAlarm[] = [
    {
      alarmId: "a1",
      factoryId: "factory-1",
      reason: "需要确认",
      createdAt: "2026-12-31T00:00:00.000Z",
      acknowledgedAt: null,
    },
  ];
  let counts = { outboxL2: 1, mstarView: 1 };
  const sceneListeners = new Set<(event: unknown) => void>();
  const published: PetActivity[] = [];

  const stop = watchPetActivity(
    {
      bus,
      listAlarms: () => alarms,
      turnActive: () => false,
      listFactories: () => [],
      pendingDecisionCounts: () => counts,
      subscribeSceneEvents: (listener) => {
        sceneListeners.add(listener);
        return () => sceneListeners.delete(listener);
      },
    },
    (next) => published.push(next),
  );
  try {
    expect(published[published.length - 1]).toEqual({
      mode: "needs-attention",
      label: "待我处理 · 3",
      count: 3,
      activeWorkers: 0,
    });
    alarms = [];
    counts = { outboxL2: 0, mstarView: 0 };
    for (const listener of sceneListeners) listener({ kind: "harness_refreshed" });
    expect(published[published.length - 1]).toEqual({
      mode: "idle",
      label: "待命",
      count: 0,
      activeWorkers: 0,
    });
  } finally {
    stop();
  }
});
