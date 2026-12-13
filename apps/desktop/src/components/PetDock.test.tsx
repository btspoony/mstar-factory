import { expect, open, test } from "nsh/test";

// Mounts PetDock in the native-probe harness without mounting the Pet window
// in the production shell before the native VoiceOver and hit-test gates pass.
const PROBE = "../../probes/pet-overlay/App.tsx";

test("shows the exact Pet copy and exact accessible name without a duplicate M", async () => {
  const app = await open(PROBE);
  await app.waitUntil(() => app.texts().includes("Console ready"));
  const texts = app.texts();
  expect(texts.filter((text) => text === "Morning Star")).toHaveLength(1);
  expect(texts.filter((text) => text === "Console ready")).toHaveLength(1);

  expect(app.count("label:Morning Star Pet dock")).toBe(1);
  const ax = JSON.stringify(app.accessibility());
  expect(ax).toContain('"label":"Morning Star Pet dock"');
  expect(ax).not.toMatch(/"(?:label|name)":"M"/);
});

test("reports Shortcut unavailable only when the shortcut is unavailable", async () => {
  const unanswered = await open(PROBE, { platform: "macos" });
  expect(unanswered.texts()).toContain("Morning Star");
  expect(unanswered.texts()).toContain("Console ready");
  expect(unanswered.texts()).not.toContain("Shortcut unavailable");

  const refused = await open(PROBE);
  await refused.waitUntil(() => refused.texts().includes("Shortcut unavailable"), { timeout: 10000 });
  expect(refused.texts().filter((text) => text === "Shortcut unavailable")).toHaveLength(1);
  expect(refused.texts()).toContain("Morning Star");
  expect(refused.texts()).toContain("Console ready");
});

test("the appearance entry is the one native hit target and reports its press", async () => {
  const app = await open(PROBE);
  await app.waitUntil(() => app.texts().includes("Console ready"));
  expect(app.count("id:pet-appearance")).toBe(1);
  expect(app.accessibility("id:pet-appearance")).toMatchObject({ role: "button", label: "外观" });
  await app.press("id:pet-appearance");
  await app.waitUntil(() => app.texts().includes("Appearances: 1"), { timeout: 10000 });
});

test("makes no factory, connection or activity claim", async () => {
  const app = await open(PROBE);
  await app.waitUntil(() => app.texts().includes("Console ready"));
  expect(app.texts().join("\n")).not.toMatch(/factory|connect|online|offline|sync|badge|progress|hub/i);
});
