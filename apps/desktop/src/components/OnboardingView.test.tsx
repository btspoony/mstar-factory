import { expect, open, test } from "nsh/test";
import { AGENT_CATALOG } from "../agents-hub-catalog";
import { engineIcon, onboardingSceneState } from "./OnboardingView";

const PROBE = "../../probes/onboarding/App.tsx";
const DESKTOP = { platform: "macos", width: 800, height: 700 } as const;

interface LayoutNode {
  readonly type: string;
  readonly testID?: string | null;
  readonly children: readonly LayoutNode[];
}

function layoutHasCanvas(nodes: readonly LayoutNode[], testID: string): boolean {
  for (const node of nodes) {
    if (node.testID === testID && node.type === "canvas") return true;
    if (layoutHasCanvas(node.children, testID)) return true;
  }
  return false;
}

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
  // Decorative status glyphs stay out of the accessibility tree; readable text stays.
  expect(app.accessibility("text:!")).toBeNull();
  expect(app.accessibility("id:engine-status-codex")?.name).toBe("需登录");
  expect(app.accessibility("id:onboarding-title")?.name).toBe("选择驱动引擎");
  // P3: no engine is preselected after discovery; the idle detail invites an explicit click.
  expect(app.texts()).toContain("本机已发现 4 个驱动引擎");
  expect(app.texts()).toContain("选择一项查看检查结果，就绪后即可进入工厂。");
  expect(app.accessibility("id:engine-row-claude")).toMatchObject({ selected: false });
  expect(app.accessibility("id:engine-row-dsh")).toMatchObject({ selected: false });
  expect(app.accessibility("id:onboarding-primary")).toMatchObject({ disabled: true });
  expect(app.texts()).toContain("已安装可用");
  expect(app.texts()).toContain("需要处理");
  // Idle summary replaces the empty black with machine counts and the next step.
  expect(app.shows("id:onboarding-idle-summary")).toBe(true);
  expect(app.texts()).toContain("本机环境");
  expect(app.texts()).toContain("已就绪 3 · 需处理 1");
  expect(app.texts()).toContain("下一步");
  expect(app.texts()).toContain("进入工厂，选择项目");
  // The summary is a flat top-line block anchored just above the settings hint.
  const summary = app.layout("id:onboarding-idle-summary");
  expect(summary).not.toBeNull();
  expect(summary!.clipped).toBe(false);
  const summaryStyle = app.viewStyle("id:onboarding-idle-summary");
  expect(summaryStyle?.borderWidths?.[0] ?? 0).toBeGreaterThan(0);
  expect(summaryStyle?.borderWidths?.slice(1) ?? []).toEqual([0, 0, 0]);
  expect(summaryStyle?.cornerRadii ?? []).toHaveLength(0);
  const hint = app.layout("id:onboarding-persistence-hint");
  expect(hint).not.toBeNull();
  expect(hint!.y - (summary!.y + summary!.height)).toBeGreaterThanOrEqual(0);
  expect(hint!.y - (summary!.y + summary!.height)).toBeLessThan(24);
  const leftScroll = app.layout("id:onboarding-scroll");
  expect(leftScroll).not.toBeNull();
  expect(summary!.y).toBeGreaterThanOrEqual(leftScroll!.y + leftScroll!.height - 1);
  expect(summary!.y - (leftScroll!.y + leftScroll!.height)).toBeLessThanOrEqual(4);
  // Ready cards in the usable group weaken to a dot; blocked cards keep glyph and text.
  expect(app.shows("id:engine-ready-dot-dsh")).toBe(true);
  expect(app.accessibility("id:engine-status-dsh")).toMatchObject({ label: "已就绪" });
  expect(app.shows("id:engine-ready-dot-codex")).toBe(false);
  expect(app.accessibility("id:engine-status-codex")).toMatchObject({ label: "需登录" });
  expect(app.texts()).toContain("需登录");
  expect(app.texts()).toContain("!");
  // The settings hint carries the prototype info icon, not the paperclip scope mark.
  expect(app.shows("id:onboarding-settings-icon-info")).toBe(true);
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
  // The half-width cell toggle keeps the complete catalog copy.
  expect(app.texts("id:catalog-toggle").join("")).toBe("查看全部 26 个支持列表");
  // The right column carries the quiet ready legend at its bottom edge.
  expect(app.shows("id:onboarding-ready-legend")).toBe(true);
  const legend = app.layout("id:onboarding-ready-legend");
  expect(legend).not.toBeNull();
  expect(legend!.clipped).toBe(false);
  expect(legend!.x).toBeGreaterThanOrEqual(list!.x);
  expect(legend!.x + legend!.width).toBeLessThanOrEqual(list!.x + list!.width + 1);
  expect(legend!.y).toBeGreaterThanOrEqual(toggle!.y + toggle!.height);
  expect(app.texts("id:onboarding-ready-legend").join("\n")).toContain("已就绪");
  expect(app.texts("id:onboarding-ready-legend").join("\n")).toContain("仅列出本机已安装的驱动引擎");

  await app.press("id:engine-row-dsh");
  await app.waitUntil(() => app.texts().includes("驱动引擎已就绪"), { timeout: 15000 });
  expect(app.accessibility("id:engine-row-dsh")).toMatchObject({ selected: true });
  expect(app.accessibility("text:✓")).toBeNull();
  expect(app.accessibility("id:onboarding-title")?.name).toBe("驱动引擎已就绪");
  expect(app.accessibility("id:onboarding-step-0")).toMatchObject({ label: "第 1 步 选择驱动引擎" });
  expect(app.accessibility("id:engine-row-claude")).toMatchObject({ selected: false });
  expect(app.accessibility("id:onboarding-primary")).toMatchObject({ disabled: false });
  // The flat summary stays visible on the selected state and the body copy matches 进入工厂.
  expect(app.shows("id:onboarding-idle-summary")).toBe(true);
  expect(app.texts("id:onboarding-idle-summary").join("\n")).toContain("已就绪 3 · 需处理 1");
  expect(app.texts("id:onboarding-idle-summary").join("\n")).toContain("进入工厂，选择项目");
  expect(app.texts("id:onboarding-detail-hint").join("\n")).toContain(
    "保存成功后，下次启动将直接进入工厂。",
  );
  expect(app.texts().join("\n")).not.toContain("进入工作台");
  expect(app.shows("id:onboarding-ready-legend")).toBe(true);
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
  expect(app.shows("id:engine-ready-dot-codex")).toBe(false);
  expect(app.accessibility("id:engine-status-codex")).toMatchObject({ label: "需登录" });
  await app.press("id:engine-row-codex");
  await app.waitUntil(() => app.texts().includes("Codex 尚未完成登录授权"), { timeout: 15000 });
  expect(app.texts()).toContain("codex login");
  expect(app.shows("id:guide-copy-0")).toBe(true);
  expect(app.shows("id:guide-action")).toBe(true);
  expect(app.texts().join("\n")).toContain("右侧其他驱动引擎");
  // Recovery guidance is an amber inline card below the right-column grid; the left keeps one hint line.
  expect(app.shows("id:onboarding-recovery-card")).toBe(true);
  expect(app.shows("id:onboarding-ready-legend")).toBe(false);
  const guide = app.layout("id:onboarding-guide");
  const card = app.layout("id:onboarding-recovery-card");
  const copy = app.layout("id:guide-copy-0");
  const action = app.layout("id:guide-action");
  const listScroll = app.layout("id:onboarding-list-scroll");
  const rescan = app.layout("id:onboarding-rescan");
  const list = app.layout("id:onboarding-list");
  expect(guide).not.toBeNull();
  expect(guide!.clipped).toBe(false);
  expect(card).not.toBeNull();
  expect(card!.clipped).toBe(false);
  expect(card!.x).toBeGreaterThanOrEqual(list!.x);
  expect(copy).not.toBeNull();
  expect(copy!.clipped).toBe(false);
  expect(action).not.toBeNull();
  expect(action!.clipped).toBe(false);
  expect(listScroll).not.toBeNull();
  expect(guide!.y).toBeGreaterThanOrEqual(listScroll!.y);
  expect(guide!.y + guide!.height <= listScroll!.y + listScroll!.height + 1).toBe(true);
  const cardStyle = app.viewStyle("id:onboarding-recovery-card");
  expect(cardStyle?.borderWidths?.[0] ?? 0).toBeGreaterThan(0);
  expect(cardStyle?.borderWidths?.[1] ?? 0).toBeGreaterThan(0);
  expect(cardStyle?.borderWidths?.[2] ?? 0).toBeGreaterThan(0);
  expect(cardStyle?.borderWidths?.[3] ?? 0).toBeGreaterThan(0);
  expect(app.shows("id:onboarding-detail-hint")).toBe(true);
  expect(app.texts("id:onboarding-detail-hint").join("\n")).toContain("在终端完成登录后重新检查。");
  expect(app.shows("id:onboarding-idle-summary")).toBe(true);
  expect(app.texts("id:onboarding-idle-counts").join("\n")).toContain("需处理 1");
  expect(rescan).not.toBeNull();
  expect(rescan!.clipped).toBe(false);
  expect(rescan!.x).toBeGreaterThanOrEqual(list!.x);
});

test("empty discovery shows the curated six and keeps the 26-item catalog collapsed", async () => {
  const app = await open(PROBE, DESKTOP);
  await app.waitUntil(() => app.shows("id:curated-list"), { timeout: 15000 });
  expect(app.texts()).toContain("精选驱动引擎");
  expect(app.texts()).toContain("查看全部 26 个支持列表");
  // Curated placeholder rows keep the visible ○ 未安装 copy but hide the ○ mark from the accessibility tree.
  expect(app.texts("id:curated-state-claude")).toEqual(["○ 未安装"]);
  expect(app.accessibility("id:curated-state-claude")?.name).toBe("未安装");
  expect(app.accessibility("text:○")).toBeNull();
  expect(app.shows("id:curated-claude")).toBe(true);
  expect(app.shows("id:curated-cursor-agent")).toBe(true);
  const curatedTree = app.layoutTree();
  for (const entry of ["claude", "codex", "dsh", "opencode", "kimi", "cursor-agent"]) {
    expect(layoutHasCanvas(curatedTree, `engine-mark-${entry}`)).toBe(true);
  }
  expect(app.shows("id:catalog-list")).toBe(false);
  expect(app.accessibility("id:onboarding-primary")).toMatchObject({ disabled: true });

  await app.press("id:catalog-toggle");
  await app.waitUntil(() => app.shows("id:catalog-list"), { timeout: 10000 });
  expect(app.texts()).toContain("收起列表");
  expect(app.texts()).not.toContain("查看全部 26 个支持列表");
  expect(app.texts("id:catalog-state-claude")).toEqual(["未安装"]);
  expect(app.shows("id:onboarding-ready-legend")).toBe(false);
  const catalogTree = app.layoutTree();
  for (const entry of AGENT_CATALOG) {
    expect(layoutHasCanvas(catalogTree, `engine-mark-${entry.entry}`)).toBe(true);
  }
  expect(app.accessibility("id:catalog-item-claude")).toMatchObject({ label: "Claude Code，原生 SDK" });
  expect(app.accessibility("id:catalog-item-dsh")).toMatchObject({
    label: "DeepSeek Harness，原生 SDK / ACP",
  });
  expect(app.shows("id:catalog-item-prime-agent")).toBe(true);

  await app.press("id:catalog-toggle");
  await app.waitUntil(() => !app.shows("id:catalog-list"), { timeout: 10000 });
  await app.waitUntil(() => app.texts().includes("查看全部 26 个支持列表"), { timeout: 10000 });
  expect(app.texts()).not.toContain("收起列表");
});

test("expanded catalog labels each engine state and collapses from a compact title-bar button", async () => {
  const app = await open(PROBE, DESKTOP);
  await app.waitUntil(() => app.texts().includes("未找到可用的驱动引擎"), { timeout: 15000 });
  await app.press("id:probe-multi-mixed");
  await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 10000 });
  await app.press("id:onboarding-rescan");
  await app.waitUntil(
    () =>
      app.accessibility("id:engine-row-dsh")?.label === "DeepSeek Harness：已就绪" &&
      app.accessibility("id:engine-row-codex")?.label === "Codex：需登录",
    { timeout: 15000 },
  );
  await app.press("id:catalog-toggle");
  await app.waitUntil(() => app.shows("id:catalog-list"), { timeout: 10000 });
  expect(app.texts("id:catalog-toggle").join("")).toContain("收起列表");
  expect(app.texts("id:catalog-state-claude")).toEqual(["已就绪"]);
  expect(app.texts("id:catalog-state-dsh")).toEqual(["已就绪"]);
  expect(app.texts("id:catalog-state-codex")).toEqual(["需登录"]);
  expect(app.texts("id:catalog-state-kimi")).toEqual(["未安装"]);
  expect(app.shows("id:onboarding-ready-legend")).toBe(false);
  const toggle = app.layout("id:catalog-toggle");
  const list = app.layout("id:onboarding-list");
  const catalog = app.layout("id:catalog-list");
  expect(toggle).not.toBeNull();
  expect(list).not.toBeNull();
  expect(catalog).not.toBeNull();
  expect(toggle!.height).toBeLessThanOrEqual(34);
  expect(toggle!.x).toBeGreaterThan(list!.x + list!.width / 2);
  expect(toggle!.y).toBeLessThan(catalog!.y);
  // Production protocol pill and install/login guidance stay on every row (R-FUNC).
  const claude = AGENT_CATALOG.find((entry) => entry.entry === "claude")!;
  expect(app.texts().join("\n")).toContain(claude.guidance);
  expect(app.texts().join("\n")).toContain(claude.transportLabel);
  await app.press("id:catalog-toggle");
  await app.waitUntil(() => !app.shows("id:catalog-list"), { timeout: 10000 });
  expect(app.shows("id:onboarding-ready-legend")).toBe(true);
});

test("OMP card stays single-line with a stretch-aligned protocol divider", async () => {
  const app = await open(PROBE, DESKTOP);
  await app.waitUntil(() => app.texts().includes("未找到可用的驱动引擎"), { timeout: 15000 });
  await app.press("id:probe-omp-ready");
  await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 10000 });
  await app.press("id:onboarding-rescan");
  await app.waitUntil(
    () => app.accessibility("id:engine-row-omp")?.label === "OMP (oh-my-pi)：已就绪",
    { timeout: 15000 },
  );
  const card = app.layout("id:engine-row-omp");
  const protocol = app.layout("id:engine-protocol-omp");
  const divider = app.layout("id:engine-divider-omp");
  const status = app.layout("id:engine-status-omp");
  expect(card).not.toBeNull();
  expect(card!.height).toBe(64);
  expect(protocol).not.toBeNull();
  expect(protocol!.height).toBeLessThan(24);
  expect(divider).not.toBeNull();
  expect(status).not.toBeNull();
  expect(Math.abs(divider!.y + divider!.height / 2 - (status!.y + status!.height / 2))).toBeLessThan(1.5);
  expect(app.shows("id:engine-ready-dot-omp")).toBe(true);
});

test("scanning keeps one status message and one indicator", async () => {
  const app = await open(PROBE, DESKTOP);
  await app.waitUntil(() => app.texts().includes("未找到可用的驱动引擎"), { timeout: 15000 });
  await app.press("id:probe-hold");
  await app.press("id:onboarding-rescan");
  await app.waitUntil(() => app.texts().includes("正在扫描本机驱动引擎"), { timeout: 10000 });
  expect(
    app.texts().filter((text) => text.includes("正在扫描") || text.includes("正在读取")),
  ).toEqual(["正在扫描本机驱动引擎"]);
  expect(app.shows("id:scanning-row")).toBe(false);
  expect(app.shows("id:onboarding-scanning")).toBe(true);
  expect(app.accessibility("text:⋯")).toBeNull();
  await app.press("id:probe-multi-mixed");
  await app.waitUntil(() => app.texts().includes("检查已停止"), { timeout: 10000 });
});

test("a selected ready engine lights the factory scene at stage 2", () => {
  expect(onboardingSceneState(0, false, null)).toEqual({ stage: 0, lit: false });
  expect(onboardingSceneState(0, false, "auth_unavailable")).toEqual({ stage: 0, lit: false });
  expect(onboardingSceneState(0, false, "ready")).toEqual({ stage: 2, lit: true });
  expect(onboardingSceneState(2, true, null)).toEqual({ stage: 2, lit: true });
});

test("known harnesses resolve to distinct official icons and unknown entries fall back to initials", () => {
  const official = ["claude", "omp", "agy", "qodercli", "copilot"];
  const signatures = official.map((entry) => {
    const icon = engineIcon(entry);
    expect(icon.kind).toBe("official");
    expect(icon.paths.length).toBeGreaterThan(0);
    for (const glyph of icon.paths) {
      expect(glyph.d.length).toBeGreaterThan(0);
      expect(["nonzero", "evenodd"]).toContain(glyph.fillRule);
    }
    return icon.paths.map((glyph) => glyph.d).join("|");
  });
  expect(new Set(signatures).size).toBe(official.length);

  const fallbackEntries = AGENT_CATALOG.filter((entry) => engineIcon(entry.entry).kind === "fallback");
  expect(fallbackEntries.length).toBe(AGENT_CATALOG.length - 25);
  for (const entry of fallbackEntries) {
    const icon = engineIcon(entry.entry);
    expect(icon.paths).toHaveLength(0);
    expect(/^[A-Z]{1,2}$/.test(icon.initials ?? "")).toBe(true);
  }

  const unknown = engineIcon("missing-harness");
  expect(unknown.kind).toBe("fallback");
  expect(unknown.paths).toHaveLength(0);
  expect(/^[A-Z]{1,2}$/.test(unknown.initials ?? "")).toBe(true);
  expect(engineIcon("missing-harness").initials).toBe(unknown.initials);
});
