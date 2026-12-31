import { expect, open, test } from "nsh/test";

const PROBE = "../../probes/onboarding/App.tsx";
const DESKTOP = { platform: "macos", width: 800, height: 700 } as const;

test("split-grid renders the left detail column and grouped two-column engine cards", async () => {
  const app = await open(PROBE, DESKTOP);
  await app.waitUntil(() => app.texts().includes("未找到可用的驱动引擎"), { timeout: 15000 });
  const left = app.layout("id:onboarding-left");
  const list = app.layout("id:onboarding-list");
  expect(left).not.toBeNull();
  expect(list).not.toBeNull();
  expect(left!.width).toBe(392);
  expect(list!.width).toBe(408);
  expect(list!.x).toBeGreaterThan(left!.x);
  expect(app.layout("id:factory-scene")).toMatchObject({ width: 360, height: 142 });

  await app.press("id:probe-multi-mixed");
  await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 10000 });
  await app.press("id:onboarding-rescan");
  await app.waitUntil(
    () =>
      app.accessibility("id:engine-row-dsh")?.label === "DeepSeek Harness：已就绪" &&
      app.accessibility("id:engine-row-codex")?.label === "Codex：需登录",
    { timeout: 15000 },
  );
  // P3: no engine is preselected after discovery; the idle detail invites an explicit click.
  expect(app.texts()).toContain("本机已发现 4 个驱动引擎");
  expect(app.texts()).toContain("选择一项查看检查结果，就绪后即可进入工厂。");
  expect(app.accessibility("id:engine-row-claude")).toMatchObject({ selected: false });
  expect(app.accessibility("id:engine-row-dsh")).toMatchObject({ selected: false });
  expect(app.accessibility("id:onboarding-primary")).toMatchObject({ disabled: true });
  expect(app.texts()).toContain("已安装可用");
  expect(app.texts()).toContain("需要处理");
  expect(app.shows("id:group-usable")).toBe(true);
  expect(app.shows("id:group-attention")).toBe(true);
  expect(app.shows("id:engine-row-codex")).toBe(true);
  const claude = app.layout("id:engine-row-claude");
  const dsh = app.layout("id:engine-row-dsh");
  const opencode = app.layout("id:engine-row-opencode");
  const codex = app.layout("id:engine-row-codex");
  expect(claude).not.toBeNull();
  expect(dsh).not.toBeNull();
  expect(claude!.y).toBe(dsh!.y);
  expect(dsh!.x).toBeGreaterThan(claude!.x);
  expect(Math.abs(dsh!.width - claude!.width)).toBeLessThan(1);
  expect(opencode).not.toBeNull();
  expect(Math.abs(opencode!.width - dsh!.width)).toBeLessThan(1);
  expect(opencode!.x).toBe(claude!.x);
  expect(codex).not.toBeNull();
  expect(Math.abs(codex!.width - claude!.width)).toBeLessThan(1);
  expect(codex!.x).toBe(claude!.x);
  const toggle = app.layout("id:catalog-toggle");
  expect(toggle).not.toBeNull();
  expect(toggle!.y).toBe(codex!.y);
  expect(toggle!.x).toBeGreaterThan(codex!.x);
  expect(Math.abs(toggle!.width - codex!.width)).toBeLessThan(1);

  await app.press("id:engine-row-dsh");
  await app.waitUntil(() => app.texts().includes("驱动引擎已就绪"), { timeout: 15000 });
  expect(app.accessibility("id:engine-row-dsh")).toMatchObject({ selected: true });
  expect(app.accessibility("id:engine-row-claude")).toMatchObject({ selected: false });
  expect(app.accessibility("id:onboarding-primary")).toMatchObject({ disabled: false });
});

test("recovery state keeps the command box, retry and rescan visible inside the compact surface", async () => {
  const app = await open(PROBE, DESKTOP);
  await app.waitUntil(() => app.texts().includes("未找到可用的驱动引擎"), { timeout: 15000 });
  await app.press("id:probe-auth-unavailable");
  await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 10000 });
  await app.press("id:onboarding-rescan");
  await app.waitUntil(() => app.accessibility("id:engine-row-codex")?.label === "Codex：需登录", { timeout: 15000 });
  expect(app.accessibility("id:engine-row-codex")).toMatchObject({ selected: false });
  expect(app.shows("id:onboarding-guide")).toBe(false);
  await app.press("id:engine-row-codex");
  await app.waitUntil(() => app.texts().includes("Codex 尚未完成登录授权"), { timeout: 15000 });
  expect(app.texts()).toContain("codex login");
  expect(app.shows("id:guide-copy-0")).toBe(true);
  expect(app.shows("id:guide-action")).toBe(true);
  expect(app.texts().join("\n")).toContain("右侧其他驱动引擎");
  const guide = app.layout("id:onboarding-guide");
  const action = app.layout("id:guide-action");
  const scroll = app.layout("id:onboarding-scroll");
  const actions = app.layout("id:onboarding-actions");
  const rescan = app.layout("id:onboarding-rescan");
  const list = app.layout("id:onboarding-list");
  expect(guide).not.toBeNull();
  expect(guide!.clipped).toBe(false);
  expect(action).not.toBeNull();
  expect(action!.clipped).toBe(false);
  expect(scroll).not.toBeNull();
  expect(guide!.y + guide!.height <= scroll!.y + scroll!.height).toBe(true);
  expect(guide!.y + guide!.height <= actions!.y).toBe(true);
  expect(rescan).not.toBeNull();
  expect(rescan!.clipped).toBe(false);
  expect(rescan!.x).toBeGreaterThanOrEqual(list!.x);
});

test("empty discovery shows the curated six and keeps the 26-item catalog collapsed", async () => {
  const app = await open(PROBE, DESKTOP);
  await app.waitUntil(() => app.shows("id:curated-list"), { timeout: 15000 });
  expect(app.texts()).toContain("精选驱动引擎");
  expect(app.texts()).toContain("查看全部 26 个支持列表");
  expect(app.shows("id:curated-claude")).toBe(true);
  expect(app.shows("id:curated-cursor-agent")).toBe(true);
  expect(app.shows("id:catalog-list")).toBe(false);
  expect(app.accessibility("id:onboarding-primary")).toMatchObject({ disabled: true });

  await app.press("id:catalog-toggle");
  await app.waitUntil(() => app.shows("id:catalog-list"), { timeout: 10000 });
  expect(app.accessibility("id:catalog-item-claude")).toMatchObject({ label: "Claude Code，原生 SDK" });
  expect(app.accessibility("id:catalog-item-dsh")).toMatchObject({
    label: "DeepSeek Harness，原生 SDK / ACP",
  });
  expect(app.shows("id:catalog-item-prime-agent")).toBe(true);

  await app.press("id:catalog-toggle");
  await app.waitUntil(() => !app.shows("id:catalog-list"), { timeout: 10000 });
});
