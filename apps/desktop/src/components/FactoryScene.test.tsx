import { expect, open, test } from "nsh/test";

const PROBE = "../../probes/onboarding/App.tsx";
const DESKTOP = { platform: "macos", width: 800, height: 700 } as const;

test("FactoryScene renders 360x142 at 1x inside its rounded dark frame", async () => {
  const app = await open(PROBE, DESKTOP);
  await app.waitUntil(() => app.shows("id:factory-scene"), { timeout: 15000 });
  const scene = app.layout("id:factory-scene");
  expect(scene).not.toBeNull();
  expect(scene!.width).toBe(360);
  expect(scene!.height).toBe(142);
  const frame = app.layout("id:factory-frame");
  expect(frame).not.toBeNull();
  expect(frame!.width).toBe(368);
  expect(frame!.height).toBe(150);
  expect(scene!.x).toBe(frame!.x + 4);
  expect(scene!.y).toBe(frame!.y + 4);
});
