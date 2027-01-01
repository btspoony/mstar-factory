import { expect, open, test } from "nsh/test";
import { AgentsHub } from "agents-hub";
import { findForbiddenUiCopy } from "../console-state-v3";

const ENTRY = "./EngineSwitcher.test-entry.tsx";
const DESKTOP = { platform: "macos", width: 1360, height: 860 } as const;
// Confirms the copied text is the catalog-named command; any other text reports failure.
const CLIPBOARD = {
  nsh: { "Clipboard.writeText": (text: string) => Promise.resolve(text === "codex" ? "written" : "failed") },
} as const;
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
  const app = await open(ENTRY, { ...DESKTOP, modules: CLIPBOARD });
  await app.waitUntil(() => app.shows("id:engine-switcher-row-claude"), { timeout: 15000 });
  return app;
}

function countProbes(texts: readonly string[], entry: string): number {
  return probeList(texts).filter((item) => item === entry).length;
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
  expect(app.texts()).toContain("选择已就绪的驱动引擎，确认后生效。");
  // A single 当前使用 indicator: the footer line plus the current card's badge.
  expect(app.texts().some((text) => text.includes("正在使用"))).toBe(false);
  expect(app.texts().filter((text) => text === "当前使用")).toHaveLength(1);
  expect(app.texts().filter((text) => text === "当前使用 Claude Code")).toHaveLength(1);
  expect(app.shows("id:engine-switcher-current-claude")).toBe(true);
  expect(app.shows("id:engine-switcher-current-codex")).toBe(false);
  expect(app.texts("id:engine-switcher-current-claude")).toEqual(["当前使用"]);
  expect(maxProbes(app.texts())).toBeGreaterThan(0);
  expect(maxProbes(app.texts())).toBeLessThanOrEqual(2);
  expect(app.texts()).toContain("已安装可用");
  expect(app.texts()).toContain("需要处理");
  expect(app.texts()).toContain("‹ 返回");
  expect(app.texts()).toContain("更换驱动引擎");
  expect(app.texts()).toContain("原生 SDK");
  expect(app.shows("id:engine-mark-claude")).toBe(true);
  // The split grid sits in an 800x560 card centered in the 1360x860 window.
  const overlay = app.layout("id:engine-switcher");
  const card = app.layout("id:engine-switcher-card");
  expect(overlay).toMatchObject({ x: 0, y: 0, width: 1360, height: 860 });
  expect(card).not.toBeNull();
  expect(card!.width).toBe(800);
  expect(card!.height).toBe(560);
  expect(Math.abs(card!.x - 280)).toBeLessThan(1);
  expect(Math.abs(card!.y - 150)).toBeLessThan(1);
  expect(app.accessibility("id:engine-switcher-card")).toMatchObject({ role: "dialog" });
  const left = app.layout("id:engine-switcher-left");
  const list = app.layout("id:engine-switcher-list");
  expect(left?.width).toBe(392);
  expect(list?.width).toBe(408);
  const scene = app.layout("id:factory-scene");
  expect(scene).toMatchObject({ width: 360, height: 142 });
  // ‹ 返回 sits left-aligned above the scene.
  const back = app.layout("id:engine-switcher-back");
  expect(back).not.toBeNull();
  expect(scene).not.toBeNull();
  expect(back!.y + back!.height <= scene!.y).toBe(true);
  expect(back!.x).toBeLessThan(left!.x + left!.width / 2);
  expect(Math.abs(back!.x - scene!.x)).toBeLessThan(1);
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

test("clicking a ready row selects it and never resets it to pending or re-probes it", async () => {
  const app = await ready();
  await app.waitUntil(() => app.accessibility("id:engine-switcher-row-claude")?.label === "Claude Code：已就绪", { timeout: 10000 });
  await app.waitUntil(() => app.accessibility("id:engine-switcher-row-dsh")?.label === "DeepSeek Harness：已就绪", { timeout: 10000 });
  expect(app.accessibility("id:engine-switcher-row-claude")).toMatchObject({ selected: false });
  await app.waitUntil(() => countProbes(app.texts(), "claude") >= 1, { timeout: 10000 });
  const before = countProbes(app.texts(), "claude");
  await app.press("id:engine-switcher-row-claude");
  await app.waitUntil(() => app.accessibility("id:engine-switcher-row-claude")?.selected === true, { timeout: 10000 });
  await app.wait(150);
  expect(countProbes(app.texts(), "claude")).toBe(before);
  expect(app.accessibility("id:engine-switcher-row-claude")?.label).toBe("Claude Code：已就绪");
  expect(app.texts("id:engine-switcher-state-claude")).toEqual(["✓已就绪"]);
  expect(app.shows("id:engine-switcher-recovery-claude")).toBe(false);
});

test("a blocked engine shows the catalog recovery command, copies it and rechecks", async () => {
  const app = await ready();
  await app.waitUntil(() => app.accessibility("id:engine-switcher-row-codex")?.label === "Codex：需登录", { timeout: 10000 });
  await app.press("id:engine-switcher-row-codex");
  await app.waitUntil(() => app.shows("id:engine-switcher-recovery-codex"), { timeout: 10000 });
  const loginHint = AgentsHub.harnessMeta("codex")?.loginHint ?? "";
  expect(loginHint.length).toBeGreaterThan(0);
  expect(app.texts("id:engine-switcher-recovery-hint-codex").join("")).toBe(loginHint);
  // The command is the one the catalog hint names, never invented here.
  const command = /`([^`]+)`/.exec(loginHint)?.[1] ?? "";
  expect(command.length).toBeGreaterThan(0);
  expect(app.texts("id:engine-switcher-recovery-command-codex")).toEqual([command]);
  await app.press("id:engine-switcher-recovery-copy-codex");
  await app.waitUntil(() => app.texts("id:engine-switcher-recovery-copy-codex").includes("已复制"), { timeout: 10000 });
  await app.waitUntil(() => countProbes(app.texts(), "codex") >= 1, { timeout: 10000 });
  const before = countProbes(app.texts(), "codex");
  await app.press("id:engine-switcher-recheck-codex");
  await app.waitUntil(() => countProbes(app.texts(), "codex") === before + 1, { timeout: 10000 });
  await app.waitUntil(() => app.accessibility("id:engine-switcher-row-codex")?.label === "Codex：需登录", { timeout: 10000 });
  expect(app.accessibility("id:engine-switcher-row-codex")).toMatchObject({ selected: true });
  expectCleanCopy(app.texts());

  // An untrusted discovery row has no runtime; recheck rescans the machine.
  await app.waitUntil(() => stateText(app.texts()).includes("discovers:1"), { timeout: 10000 });
  await app.press("id:engine-switcher-row-kimi");
  await app.waitUntil(() => app.shows("id:engine-switcher-recheck-kimi"), { timeout: 10000 });
  await app.press("id:engine-switcher-recheck-kimi");
  await app.waitUntil(() => stateText(app.texts()).includes("discovers:2"), { timeout: 10000 });
  await app.waitUntil(() => app.shows("id:engine-switcher-row-kimi"), { timeout: 10000 });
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
