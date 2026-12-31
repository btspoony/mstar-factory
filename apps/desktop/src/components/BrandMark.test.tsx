import { expect, open, test } from "nsh/test";
import { BRAND_MARK_SHAPES } from "./BrandMark";

const ONBOARDING = "../../probes/onboarding/App.tsx";
const CONSOLE = "./ForemanConsole.test-entry.tsx";
const ONBOARDING_DESKTOP = { platform: "macos", width: 800, height: 700 } as const;
const WIDE = { platform: "macos", width: 1360, height: 860 } as const;

test("morning-beacon badge defines three token-painted shapes on the 20x20 grid", () => {
  expect(BRAND_MARK_SHAPES.map((shape) => shape.tone)).toEqual(["accent", "ink-dim", "ink"]);
  for (const shape of BRAND_MARK_SHAPES) {
    expect(shape.d.startsWith("M")).toBe(true);
    expect(shape.d.length).toBeGreaterThan(20);
  }
});

test("BrandMark mounts in the onboarding left column and at the top of the workbench rail", async () => {
  const onboarding = await open(ONBOARDING, ONBOARDING_DESKTOP);
  await onboarding.waitUntil(() => onboarding.shows("id:onboarding-brand-mark"), { timeout: 15000 });
  const left = onboarding.layout("id:onboarding-left");
  const onboardingMark = onboarding.layout("id:onboarding-brand-mark");
  expect(left).not.toBeNull();
  expect(onboardingMark).not.toBeNull();
  expect(onboardingMark!.width).toBe(28);
  expect(onboardingMark!.height).toBe(28);
  expect(onboardingMark!.x).toBeGreaterThanOrEqual(left!.x);
  expect(onboardingMark!.y).toBeGreaterThanOrEqual(left!.y);
  expect(onboardingMark!.y).toBeLessThan(onboarding.layout("id:factory-frame")!.y);
  expect(onboarding.accessibility("id:onboarding-brand-mark")).toMatchObject({
    label: "Morning Star Factory",
  });

  const app = await open(CONSOLE, WIDE);
  await app.waitUntil(
    () => app.shows("id:workbench-rail") && app.shows("id:rail-brand-mark"),
    { timeout: 15000 },
  );
  const rail = app.layout("id:workbench-rail");
  const railMark = app.layout("id:rail-brand-mark");
  expect(railMark).not.toBeNull();
  expect(railMark!.width).toBe(32);
  expect(railMark!.height).toBe(32);
  expect(railMark!.y).toBeLessThan(app.layout("id:rail-item-canvas")!.y);
  expect(railMark!.x).toBeGreaterThanOrEqual(rail!.x);
});
