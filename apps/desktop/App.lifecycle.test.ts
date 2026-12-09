import { expect, open, test } from "nsh/test";

// Reading whether the app quit is headless-only, so the process-lifecycle
// assertions live here rather than in App.test.tsx.
const DESKTOP = { platform: "macos" } as const;

test("closing the console hides it, the app keeps running, and reopen shows it", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.window("console").pressClose();
  await app.wait(200);
  expect(app.window("console").state()).toMatchObject({ visible: false });
  expect(app.quit()).toBe(false);
  await app.reopen();
  expect(app.window("console").state()).toMatchObject({ visible: true });
});

test("the hide control hides the console without ending the app", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.press("id:hide");
  await app.wait(200);
  expect(app.window("console").state()).toMatchObject({ visible: false });
  expect(app.quit()).toBe(false);
});

test("the quit control ends the app, as the tray's Quit does", async () => {
  const app = await open("./App.tsx", DESKTOP);
  await app.press("id:quit");
  expect(app.quit()).toBe(true);
});

test("without the application capability quit is refused", async () => {
  const app = await open("./probes/no-application/App.tsx", DESKTOP);
  await app.press("id:quit");
  await app.wait(200);
  expect(app.quit()).toBe(false);
  expect(app.windowIds()).toEqual(["console"]);
});
