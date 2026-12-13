import { expect, open, test } from "nsh/test";

// Mounts PetDock in the native-probe harness without mounting the Pet window
// in the production shell before the native VoiceOver and hit-test gates pass.
const PROBE = "../../probes/pet-overlay/App.tsx";

test("shows the Pet copy and its one action without a duplicate M", async () => {
  const app = await open(PROBE);
  await app.waitUntil(() => app.texts().includes("打开控制台"));
  const texts = app.texts();
  expect(texts.filter((text) => text === "Morning Star")).toHaveLength(1);
  expect(texts.filter((text) => text === "打开控制台")).toHaveLength(1);
  expect(texts).toContain("晨星工厂 · 拖动移动");

  expect(app.count("id:pet-open")).toBe(1);
  expect(app.accessibility("id:pet-open")).toMatchObject({ role: "button", label: "打开控制台" });
  const ax = JSON.stringify(app.accessibility());
  expect(ax).toContain('"label":"打开控制台"');
  expect(ax).not.toMatch(/"(?:label|name)":"M"/);
});

test("reports Shortcut unavailable only when the shortcut is unavailable", async () => {
  const unanswered = await open(PROBE, { platform: "macos" });
  await unanswered.waitUntil(() => unanswered.texts().includes("打开控制台"));
  expect(unanswered.texts()).toContain("Morning Star");
  expect(unanswered.texts()).not.toContain("Shortcut unavailable");

  const refused = await open(PROBE);
  await refused.waitUntil(() => refused.texts().includes("Shortcut unavailable"), { timeout: 10000 });
  expect(refused.texts().filter((text) => text === "Shortcut unavailable")).toHaveLength(1);
  expect(refused.texts()).toContain("打开控制台");
});

test("a click opens the console while a drag on the card does not", async () => {
  const app = await open(PROBE);
  await app.waitUntil(() => app.texts().includes("打开控制台"));

  await app.drag("id:pet-drag", { x: 30, y: 20 });
  await app.waitUntil(() => app.texts().includes("Opens: 0"), { timeout: 10000 });

  await app.press("id:pet-open");
  await app.waitUntil(() => app.texts().includes("Opens: 1"), { timeout: 10000 });
});

test("offers no appearance control, factory, connection or activity claim", async () => {
  const app = await open(PROBE);
  await app.waitUntil(() => app.texts().includes("打开控制台"));
  expect(app.count("id:pet-appearance")).toBe(0);
  expect(app.texts()).not.toContain("外观");
  expect(app.texts().join("\n")).not.toMatch(/factory|connect|online|offline|sync|badge|progress|hub/i);
});
