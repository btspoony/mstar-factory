import { expect, open, test } from "nsh/test";
import { findForbiddenUiCopy } from "../console-state-v3";

const ENTRY = "./EngineSwitcher.test-entry.tsx";
const DESKTOP = { platform: "macos", width: 800, height: 560 } as const;
const FORBIDDEN_COPY = ["Agents Hub", "大脑", "Foreman 脑"] as const;

function expectCleanCopy(texts: readonly string[]) {
  const joined = texts.join("\n");
  for (const word of FORBIDDEN_COPY) expect(joined).not.toContain(word);
  expect(findForbiddenUiCopy(joined)).toEqual([]);
  expect(/(?<!…)…(?!…)/.test(joined)).toBe(false);
  expect(joined.includes("无预选默认项")).toBe(false);
  expect(joined.includes("没有发送回复")).toBe(false);
}

function stateText(texts: readonly string[]): string {
  return texts.find((text) => text.startsWith("applied:")) ?? "";
}

function probeList(texts: readonly string[]): string[] {
  const match = /probes:([^ ]*)/.exec(stateText(texts));
  return match && match[1].length > 0 ? match[1].split(",") : [];
}

function maxProbes(texts: readonly string[]): number {
  const match = /maxprobes:(\d+)/.exec(stateText(texts));
  return match ? Number(match[1]) : 0;
}

async function ready() {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:engine-switcher-row-claude"), { timeout: 15000 });
  return app;
}

test("scan lists agentic runtimes with official names and status copy, excluding non-agentic entries", async () => {
  const app = await ready();
  expect(app.shows("id:engine-switcher")).toBe(true);
  expect(app.shows("id:engine-switcher-row-claude")).toBe(true);
  expect(app.shows("id:engine-switcher-row-codex")).toBe(true);
  expect(app.shows("id:engine-switcher-row-dsh")).toBe(true);
  expect(app.shows("id:engine-switcher-row-gemini")).toBe(false);
  expect(app.shows("id:engine-switcher-row-kimi")).toBe(true);
  expect(app.accessibility("id:engine-switcher-row-kimi")?.label).toBe("Kimi Code：未通过信任");
  await app.waitUntil(() => app.accessibility("id:engine-switcher-row-claude")?.label === "Claude Code：已就绪", { timeout: 10000 });
  await app.waitUntil(() => probeList(app.texts()).includes("dsh"), { timeout: 10000 });
  // Opening the switcher never preselects the current or first engine.
  expect(app.accessibility("id:engine-switcher-row-claude")).toMatchObject({ selected: false });
  expect(app.accessibility("id:engine-switcher-row-codex")).toMatchObject({ selected: false });
  expect(app.enabled("id:engine-switcher-apply")).toBe(false);
  expect(app.shows("id:engine-switcher-detail")).toBe(false);
  expect(app.texts()).toContain("正在使用 Claude Code");
  expect(app.texts()).toContain("选择已就绪的驱动引擎，确认后生效。");
  expect(maxProbes(app.texts())).toBeGreaterThan(0);
  expect(maxProbes(app.texts())).toBeLessThanOrEqual(2);
  expect(app.texts()).toContain("已安装可用");
  expect(app.texts()).toContain("需要处理");
  expect(app.texts()).toContain("‹ 返回");
  expect(app.texts()).toContain("更换驱动引擎");
  expect(app.texts()).toContain("原生 SDK");
  expect(app.shows("id:engine-mark-claude")).toBe(true);
  const left = app.layout("id:engine-switcher-left");
  const list = app.layout("id:engine-switcher-list");
  expect(left?.width).toBe(392);
  expect(list?.width).toBe(408);
  expect(app.layout("id:factory-scene")).toMatchObject({ width: 360, height: 142 });
  const claude = app.layout("id:engine-switcher-row-claude");
  const dsh = app.layout("id:engine-switcher-row-dsh");
  const codex = app.layout("id:engine-switcher-row-codex");
  const kimi = app.layout("id:engine-switcher-row-kimi");
  expect(claude).not.toBeNull();
  expect(dsh).not.toBeNull();
  expect(codex).not.toBeNull();
  expect(kimi).not.toBeNull();
  expect(claude!.y).toBe(dsh!.y);
  expect(dsh!.x).toBeGreaterThan(claude!.x);
  expect(Math.abs(dsh!.width - claude!.width)).toBeLessThan(1);
  expect(codex!.y).toBe(kimi!.y);
  expect(kimi!.x).toBeGreaterThan(codex!.x);
  expect(Math.abs(kimi!.width - codex!.width)).toBeLessThan(1);
  expect(app.shows("id:engine-switcher-catalog-toggle")).toBe(true);
  // D3: even groups keep the catalog toggle below them at full width.
  const toggle = app.layout("id:engine-switcher-catalog-toggle");
  expect(toggle).not.toBeNull();
  expect(toggle!.y).toBeGreaterThan(kimi!.y);
  expect(toggle!.width).toBeGreaterThan(kimi!.width * 2);
  expectCleanCopy(app.texts());
});

test("selecting probes, apply enables only when ready and calls onApply", async () => {
  const app = await ready();
  await app.press("id:engine-switcher-row-codex");
  await app.waitUntil(() => app.accessibility("id:engine-switcher-row-codex")?.label === "Codex：需登录", { timeout: 10000 });
  expect(app.accessibility("id:engine-switcher-row-codex")).toMatchObject({ selected: true });
  expect(app.shows("id:engine-switcher-detail")).toBe(true);
  expect(probeList(app.texts())).toContain("codex");
  expect(app.enabled("id:engine-switcher-apply")).toBe(false);
  await expect(app.press("id:engine-switcher-apply")).rejects.toMatchObject({
    code: "ERR_NSH_TEST_DISABLED",
  });
  expect(stateText(app.texts())).toContain("applied:none");

  await app.press("id:engine-switcher-row-dsh");
  await app.waitUntil(() => app.accessibility("id:engine-switcher-row-dsh")?.label === "DeepSeek Harness：已就绪" && app.accessibility("id:engine-switcher-row-dsh")?.selected === true, { timeout: 10000 });
  expect(probeList(app.texts())).toContain("dsh");
  expect(app.enabled("id:engine-switcher-apply")).toBe(true);
  await app.press("id:engine-switcher-apply");
  await app.waitUntil(() => !app.shows("id:engine-switcher"), { timeout: 10000 });
  expect(stateText(app.texts())).toContain("applied:dsh");
  expectCleanCopy(app.texts());
});

test("clicking a ready row selects it and re-runs its runtime probe", async () => {
  const app = await ready();
  await app.waitUntil(() => app.accessibility("id:engine-switcher-row-claude")?.label === "Claude Code：已就绪", { timeout: 10000 });
  expect(app.accessibility("id:engine-switcher-row-claude")).toMatchObject({ selected: false });
  const countClaudeProbes = () => probeList(app.texts()).filter((entry) => entry === "claude").length;
  await app.waitUntil(() => countClaudeProbes() >= 1, { timeout: 10000 });
  const before = countClaudeProbes();
  await app.press("id:engine-switcher-row-claude");
  await app.waitUntil(() => countClaudeProbes() === before + 1, { timeout: 10000 });
  expect(app.accessibility("id:engine-switcher-row-claude")).toMatchObject({ selected: true });
});

test("back cancels without applying, preserves selection and closes the client; rescan rescans", async () => {
  const app = await ready();
  await app.waitUntil(() => stateText(app.texts()).includes("discovers:1"), { timeout: 10000 });
  await app.press("id:engine-switcher-rescan");
  await app.waitUntil(() => stateText(app.texts()).includes("discovers:2"), { timeout: 10000 });
  await app.waitUntil(() => app.shows("id:engine-switcher-row-claude"), { timeout: 10000 });

  await app.press("id:engine-switcher-back");
  await app.waitUntil(() => !app.shows("id:engine-switcher"), { timeout: 10000 });
  const afterCancel = stateText(app.texts());
  expect(afterCancel).toContain("cancels:1");
  expect(afterCancel).toContain("applied:none");
  expect(afterCancel).not.toContain("closes:0");

  await app.press("id:fixture-reopen");
  await app.waitUntil(() => app.shows("id:engine-switcher-row-claude"), { timeout: 10000 });
  expectCleanCopy(app.texts());
});

test("rescanning while two probes are in flight never exceeds two real probes", async () => {
  const app = await ready();
  await app.waitUntil(
    () => app.accessibility("id:engine-switcher-row-dsh")?.label === "DeepSeek Harness：已就绪",
    { timeout: 10000 },
  );
  const before = probeList(app.texts()).length;
  await app.press("id:fixture-held");
  await app.waitUntil(() => !app.shows("id:engine-switcher"), { timeout: 10000 });
  await app.press("id:fixture-reopen");
  await app.waitUntil(() => app.shows("id:engine-switcher-row-claude"), { timeout: 10000 });
  await app.waitUntil(() => probeList(app.texts()).length >= before + 2, { timeout: 10000 });
  await app.press("id:engine-switcher-rescan");
  await app.waitUntil(() => stateText(app.texts()).includes("discovers:3"), { timeout: 10000 });
  await app.waitUntil(() => app.shows("id:engine-switcher-row-claude"), { timeout: 10000 });
  await app.wait(50);
  expect(maxProbes(app.texts())).toBeLessThanOrEqual(2);
  expect(probeList(app.texts())).toEqual(["claude", "codex", "dsh", "claude", "codex"]);

  await app.press("id:fixture-release");
  await app.waitUntil(
    () => app.accessibility("id:engine-switcher-row-dsh")?.label === "DeepSeek Harness：已就绪",
    { timeout: 10000 },
  );
  expect(maxProbes(app.texts())).toBeLessThanOrEqual(2);
});

test("empty and error states stay calm and rescan recovers", async () => {
  const app = await ready();
  await app.press("id:fixture-empty");
  await app.waitUntil(() => !app.shows("id:engine-switcher"), { timeout: 10000 });
  await app.press("id:fixture-reopen");
  await app.waitUntil(() => app.shows("id:engine-switcher-empty"), { timeout: 10000 });
  expect(app.shows("id:engine-switcher-rescan")).toBe(true);
  expect(app.enabled("id:engine-switcher-apply")).toBe(false);

  await app.press("id:fixture-error");
  await app.waitUntil(() => !app.shows("id:engine-switcher"), { timeout: 10000 });
  await app.press("id:fixture-reopen");
  await app.waitUntil(() => app.shows("id:engine-switcher-error"), { timeout: 10000 });
  expect(app.shows("id:engine-switcher-rescan")).toBe(true);

  await app.press("id:fixture-normal");
  await app.press("id:fixture-reopen");
  await app.waitUntil(() => app.shows("id:engine-switcher-row-claude"), { timeout: 10000 });
  expectCleanCopy(app.texts());
});
