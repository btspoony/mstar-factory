import { expect, open, test } from "nsh/test";

// Mounts PetDock in the native-probe harness without mounting the Pet window
// in the production shell before the native VoiceOver and hit-test gates pass.
const PROBE = "../../probes/pet-overlay/App.tsx";
const DESKTOP = { platform: "macos" } as const;

test("shows only the onboarding worker as one accessible button", async () => {
  const app = await open(PROBE, DESKTOP);
  await app.waitUntil(() => app.texts().includes("Opens: 0"));
  const texts = app.texts();
  expect(texts).not.toContain("Morning Star");
  expect(texts.filter((text) => text === "打开控制台")).toHaveLength(0);
  expect(texts.join("\n")).not.toMatch(/shortcut|快捷键/i);

  expect(app.count("id:pet-worker")).toBe(1);
  expect(app.layout("id:pet-worker")).toMatchObject({ width: 64, height: 64, clipped: false });
  expect(app.accessibility("id:pet-worker")).toMatchObject({
    role: "button",
    label: "小星 · 点击打开控制台",
  });
});

test("a press on the worker opens the console and a drag on it does not", async () => {
  const app = await open(PROBE, DESKTOP);
  await app.waitUntil(() => app.texts().includes("Opens: 0"));

  await app.drag("id:pet-worker", { x: 30, y: 20 });
  await app.wait(150);
  expect(app.texts()).toContain("Opens: 0");

  await app.press("id:pet-worker");
  await app.waitUntil(() => app.texts().includes("Opens: 1"), { timeout: 10000 });
});

test("offers no appearance control, factory, connection or activity claim", async () => {
  const app = await open(PROBE, DESKTOP);
  await app.waitUntil(() => app.texts().includes("Opens: 0"));
  expect(app.count("id:pet-appearance")).toBe(0);
  expect(app.texts()).not.toContain("外观");
  expect(app.texts().join("\n")).not.toMatch(/factory|connect|online|offline|sync|badge|progress|hub/i);
});

const ENTRY = "./PetDock.test-entry.tsx";
const PET_SIZE = { platform: "macos", width: 64, height: 64 } as const;

test("idle PetDock shows no badge and a press still opens the console", async () => {
  const app = await open(ENTRY, PET_SIZE);
  await app.waitUntil(() => app.shows("id:pet-worker"), { timeout: 15000 });
  expect(app.count("id:pet-badge")).toBe(0);
  expect(app.accessibility("id:pet-worker")).toMatchObject({
    role: "button",
    label: "小星 · 点击打开控制台",
  });

  await app.press("id:pet-worker");
  await app.waitUntil(() => app.texts().includes("opens:1"), { timeout: 10000 });
});

test("working PetDock renders no count badge", async () => {
  const app = await open(ENTRY, PET_SIZE);
  await app.waitUntil(() => app.shows("id:pet-worker"), { timeout: 15000 });
  await app.press("id:pet-activity-working");
  await app.wait(100);
  expect(app.count("id:pet-badge")).toBe(0);
  expect(app.shows("id:pet-worker")).toBe(true);
});

test("PetDock with an active worker count stays 64 x 64, shows worker value and opens on press", async () => {
  const app = await open(ENTRY, PET_SIZE);
  await app.waitUntil(() => app.shows("id:pet-worker"), { timeout: 15000 });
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
  const app = await open(ENTRY, PET_SIZE);
  await app.waitUntil(() => app.shows("id:pet-worker"), { timeout: 15000 });
  await app.press("id:pet-activity-needs-attention");
  await app.waitUntil(() => app.shows("id:pet-badge"), { timeout: 10000 });
  expect(app.texts()).toContain("3");
  expect(app.accessibility("id:pet-worker")).toMatchObject({
    role: "button",
    label: "小星 · 点击展开总助理并直达待拍板事项",
    value: "3 项待拍板 · CI 缓存交付",
  });

  await app.press("id:pet-activity-idle");
  await app.waitUntil(() => app.count("id:pet-badge") === 0, { timeout: 10000 });
  expect(app.shows("id:pet-badge")).toBe(false);
});

test("PetDock syncs persona name from activity and prop while keeping 64 x 64", async () => {
  const app = await open(ENTRY, PET_SIZE);
  await app.waitUntil(() => app.shows("id:pet-worker"), { timeout: 15000 });

  await app.press("id:pet-activity-renamed");
  await app.waitUntil(
    () => app.accessibility("id:pet-worker")?.label === "星仔 · 点击展开总助理并直达待拍板事项",
    { timeout: 10000 },
  );
  expect(app.accessibility("id:pet-worker")?.value).toBe("2 项待拍板 · 权限确认");
  expect(app.layout("id:pet-worker")).toMatchObject({ width: 64, height: 64, clipped: false });
  expect(app.texts()).toContain("2");

  await app.press("id:pet-prop-rename");
  await app.waitUntil(
    () => app.accessibility("id:pet-worker")?.label === "阿星 · 点击展开总助理并直达待拍板事项",
    { timeout: 10000 },
  );
});
