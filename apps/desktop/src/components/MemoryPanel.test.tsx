import { expect, open, test, type App } from "nsh/test";
import type { MindcoreCandidateUiPort } from "../console-state-ports";
import { memoryMcpStatusText, syncKeptMemoryItem } from "./MemoryPanel";

const ENTRY = "./ForemanConsole.test-entry.tsx";
const WIDE = { platform: "macos", width: 1360, height: 860 } as const;

async function enterSubCanvas(app: App, actorId: string) {
  const selector = `id:scene-actor-select-${actorId}`;
  await app.press(selector, { position: { x: 24, y: 14 } });
  await app.press(selector, { position: { x: 24, y: 14 } });
  await app.waitUntil(
    () => app.shows("id:scene-subcanvas-breadcrumb") && app.shows("id:scene-subcanvas-stage"),
    { timeout: 10000 },
  );
  if (app.shows("id:node-inspector-drawer")) {
    await app.press("id:inspector-close");
    await app.waitUntil(() => !app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  }
}

function makeMindcorePort(overrides: Partial<MindcoreCandidateUiPort> = {}): MindcoreCandidateUiPort {
  return {
    review: async () => ({ ok: true, connected: true, persisted: true, message: "ok", snapshot: null }),
    absorbAll: async () => ({ ok: true, connected: true, persisted: true, message: "ok", snapshot: null }),
    ...overrides,
  };
}

test("syncKeptMemoryItem adopts a matching record or entry into the target factory", async () => {
  const adoptCalls: { target: string; sourceMindId: string; item: { recordId?: string; entryId?: string } }[] = [];
  const previewCalls: [string, string][] = [];
  const port = makeMindcorePort({
    adoptPreview: async (targetFactoryId, sourceFactoryId) => {
      previewCalls.push([targetFactoryId, sourceFactoryId]);
      return {
        ok: true,
        connected: true,
        persisted: false,
        message: "已读取可同步经验预览",
        preview: {
          sourceMindId: `mind:${sourceFactoryId}`,
          records: [
            { id: "rec-9", kind: "record", text: "优先复用公共组件" },
            { id: "ent-4", kind: "entry", text: "报错提示写明恢复方式" },
          ],
        },
      };
    },
    adopt: async (targetFactoryId, sourceMindId, item) => {
      adoptCalls.push({ target: targetFactoryId, sourceMindId, item });
      return { ok: true, connected: true, persisted: true, message: "已同步一条经验到当前项目" };
    },
  });

  const recordRes = await syncKeptMemoryItem(port, "factory-a", " 优先复用公共组件 ", "factory-b");
  expect(recordRes).toEqual({ ok: true, message: "已同步一条经验到当前项目" });
  const entryRes = await syncKeptMemoryItem(port, "factory-a", "报错提示写明恢复方式", "factory-c");
  expect(entryRes.ok).toBe(true);

  expect(previewCalls).toEqual([
    ["factory-b", "factory-a"],
    ["factory-c", "factory-a"],
  ]);
  expect(adoptCalls).toEqual([
    { target: "factory-b", sourceMindId: "mind:factory-a", item: { recordId: "rec-9" } },
    { target: "factory-c", sourceMindId: "mind:factory-a", item: { entryId: "ent-4" } },
  ]);
});

test("syncKeptMemoryItem surfaces honest empty, missing-port, and failure results without fake adopt", async () => {
  let previewCount = 0;
  let adoptCount = 0;
  const previewFailureMessage = "源工厂项目偏好接口缺少读取能力，无法预览可同步经验。";
  const adoptFailureMessage = "同步经验到当前项目失败（IO_FAILED），本次未写入。";
  const preview = (records: readonly { id: string; kind: "record" | "entry"; text: string }[] = [{ id: "rec-1", kind: "record", text: "另一条不相关经验" }]) => ({
    ok: true as const, connected: true, persisted: false, message: "ok",
    preview: { sourceMindId: "mind:src", records },
  });
  const baseOverrides: Partial<MindcoreCandidateUiPort> = {
    adoptPreview: async () => { previewCount += 1; return preview(); },
    adopt: async () => { adoptCount += 1; return { ok: true, connected: true, persisted: true, message: "ok" }; },
  };
  const cases: readonly {
    readonly port: MindcoreCandidateUiPort;
    readonly target: string;
    readonly message?: string;
    readonly exact?: string;
  }[] = [
    { port: makeMindcorePort(baseOverrides), target: "", message: "暂无其他可同步的项目" },
    { port: makeMindcorePort(baseOverrides), target: "factory-a" },
    { port: makeMindcorePort({}), target: "factory-b", message: "尚未接入" },
    { port: makeMindcorePort(baseOverrides), target: "factory-b", message: "未在来源项目中找到" },
    { port: makeMindcorePort({ ...baseOverrides, adoptPreview: async () => preview([]) }), target: "factory-b", message: "暂无可同步的经验记录" },
    {
      port: makeMindcorePort({ ...baseOverrides, adoptPreview: async () => ({ ok: false, connected: true, persisted: false, message: previewFailureMessage }) }),
      target: "factory-b", exact: previewFailureMessage,
    },
    {
      port: makeMindcorePort({
        ...baseOverrides,
        adoptPreview: async () => preview([{ id: "r-7", kind: "record", text: "偏好甲" }]),
        adopt: async () => ({ ok: false, connected: true, persisted: false, message: adoptFailureMessage }),
      }),
      target: "factory-b", exact: adoptFailureMessage,
    },
  ];
  for (const item of cases) {
    const result = await syncKeptMemoryItem(item.port, "factory-a", "偏好甲", item.target);
    expect(result.ok).toBe(false);
    if (item.message !== undefined) expect(result.message).toContain(item.message);
    if (item.exact !== undefined) expect(result).toEqual({ ok: false, message: item.exact });
  }
  expect(previewCount).toBe(1);
  expect(adoptCount).toBe(0);
});

test("MemoryPanel full-page and drawer variants render empty states and drawer omits 全部 tab", async () => {
  const app = await open(ENTRY, WIDE);
  await app.waitUntil(() => app.shows("id:workbench-topbar") && app.shows("id:scene-dashboard"), { timeout: 15000 });

  await app.press("id:rail-item-memory");
  await app.waitUntil(() => app.shows("id:memory-module-view") && app.shows("id:memory-panel"), { timeout: 10000 });
  expect(app.shows("id:memory-scope-all")).toBe(true);
  expect(app.accessibility("id:memory-scope-all")?.selected).toBe(true);
  expect(app.enabled("id:memory-keep-all")).toBe(false);
  expect(app.texts("id:memory-panel").join("\n")).toContain("全部记住（0）");
  expect(app.texts("id:memory-pending-section").join("\n")).toContain("暂无待确认候选。");
  expect(app.texts("id:memory-kept-section").join("\n")).toContain("暂无已生效偏好。");
  expect(app.texts("id:console-header-title")).toEqual(["记忆与经验"]);

  await app.press("id:rail-item-canvas");
  await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 10000 });
  await app.press("id:new-factory");
  await app.waitUntil(() => app.shows("id:new-factory-input"), { timeout: 10000 });
  await app.paste("id:new-factory-input", { text: "空记忆项目" });
  await app.press("id:new-factory-create");
  await app.waitUntil(() => app.shows("id:scene-actor-select-factory-1:wk-1"), { timeout: 10000 });

  await enterSubCanvas(app, "factory-1:wk-1");
  await app.waitUntil(() => app.shows("id:scene-memory-select-factory-1"), { timeout: 10000 });
  await app.press("id:scene-memory-select-factory-1");
  await app.waitUntil(() => app.shows("id:memory-panel-drawer"), { timeout: 10000 });
  expect(app.shows("id:memory-panel")).toBe(false);
  expect(app.shows("id:memory-scope-all")).toBe(false);
  expect(app.shows("id:memory-scope-factory-1")).toBe(true);
  expect(app.texts("id:memory-pending-section").join("\n")).toContain("暂无待确认候选。");
  expect(app.texts("id:memory-kept-section").join("\n")).toContain("暂无已生效偏好。");
  expect(app.texts("id:console-header-title")).toEqual(["全局画布"]);

  await app.press("id:inspector-close");
  await app.waitUntil(() => !app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  expect(app.texts("id:console-header-title")).toEqual(["全局画布"]);
});

test("MemoryPanel drawer remember/ignore and keep-all share live state with full-page module", async () => {
  const app = await open(ENTRY, WIDE);
  await app.waitUntil(() => app.shows("id:workbench-topbar"), { timeout: 15000 });
  await app.press("id:harness-mind-hub");
  await app.waitUntil(() => app.shows("id:scene-memory-select-hub-local"), { timeout: 15000 });

  for (const [text, badge] of [
    ["记住：经验甲保留原子写入", "1"],
    ["记住：经验乙先跑单测", "2"],
    ["记住：经验丙核对分支", "3"],
  ] as const) {
    await app.paste("id:hub-composer-input", { text });
    await app.waitUntil(() => app.enabled("id:hub-composer-send"), { timeout: 10000 });
    await app.press("id:hub-composer-send");
    await app.waitUntil(() => app.texts("id:rail-badge-memory")[0] === badge, { timeout: 15000 });
  }

  await app.press("id:scene-memory-select-hub-local");
  await app.waitUntil(() => app.shows("id:memory-panel-drawer"), { timeout: 10000 });
  expect(app.shows("id:memory-scope-all")).toBe(false);
  expect(app.shows("id:memory-scope-hub")).toBe(true);
  expect(app.texts("id:console-header-title")).toEqual(["全局画布"]);

  await app.press("id:memory-promote-cand-hub-1");
  await app.waitUntil(
    () => !app.shows("id:memory-candidate-cand-hub-1") &&
      app.texts("id:memory-kept-section").join("\n").includes("经验甲保留原子写入"),
    { timeout: 15000 },
  );

  await app.press("id:memory-drop-cand-hub-2");
  await app.waitUntil(
    () => !app.shows("id:memory-candidate-cand-hub-2"),
    { timeout: 15000 },
  );
  expect(app.texts("id:memory-kept-section").join("\n")).not.toContain("经验乙先跑单测");

  // Drawer keeps Canvas active and still shows hub scope in tabs.
  expect(app.texts("id:console-header-title")).toEqual(["全局画布"]);
  expect(app.shows("id:scene-dashboard")).toBe(true);

  await app.press("id:inspector-close");
  await app.waitUntil(() => !app.shows("id:node-inspector-drawer"), { timeout: 10000 });

  // Full-page module reflects the same live mutations immediately.
  await app.press("id:rail-item-memory");
  await app.waitUntil(() => app.shows("id:memory-module-view"), { timeout: 10000 });
  await app.waitUntil(
    () => app.texts("id:memory-kept-section").join("\n").includes("经验甲保留原子写入"),
    { timeout: 10000 },
  );
  expect(app.texts("id:memory-kept-section").join("\n")).not.toContain("经验乙先跑单测");
  expect(app.shows("id:memory-candidate-cand-hub-1")).toBe(false);
  expect(app.shows("id:memory-candidate-cand-hub-2")).toBe(false);
  expect(app.shows("id:memory-candidate-cand-hub-3")).toBe(true);

  // Keep-all in the drawer absorbs remaining scoped pending candidates.
  await app.press("id:rail-item-canvas");
  await app.waitUntil(() => app.shows("id:scene-memory-select-hub-local"), { timeout: 10000 });
  await app.press("id:scene-memory-select-hub-local");
  await app.waitUntil(() => app.shows("id:memory-panel-drawer"), { timeout: 10000 });
  await app.waitUntil(() => app.enabled("id:memory-keep-all"), { timeout: 10000 });
  expect(app.texts("id:memory-panel-drawer").join("\n")).toContain("全部记住（1）");
  await app.press("id:memory-keep-all");
  await app.waitUntil(
    () => !app.enabled("id:memory-keep-all") &&
      app.texts("id:memory-kept-section").join("\n").includes("经验丙核对分支"),
    { timeout: 15000 },
  );
  expect(app.texts("id:console-header-title")).toEqual(["全局画布"]);
});

test("MemoryPanel full-page scope tabs, global badge, and honest sync-to-other-project flow", async () => {
  const app = await open(ENTRY, {
    ...WIDE,
    storage: { "mstar.p2.fullConsoleCapture": "1" },
  });
  await app.waitUntil(
    () => app.shows("id:workbench-topbar") && app.shows("id:scene-actor-select-p2-orche"),
    { timeout: 20000 },
  );
  await enterSubCanvas(app, "p2-orche");
  await app.waitUntil(() => app.shows("id:scene-memory-select-factory-1"), { timeout: 10000 });

  await app.press("id:rail-item-memory");
  await app.waitUntil(() => app.shows("id:memory-panel"), { timeout: 10000 });
  expect(app.shows("id:memory-scope-all")).toBe(true);
  expect(app.shows("id:memory-scope-factory-1")).toBe(true);
  expect(app.shows("id:memory-scope-factory-2")).toBe(true);
  expect(app.shows("id:memory-scope-hub")).toBe(true);

  const allPending = app.texts("id:memory-pending-section").join("\n");
  expect(allPending).toContain("偏好留白多一点");
  expect(allPending).toContain("预览链接优先给局域网直连");
  expect(allPending).not.toContain("capture");

  // Global scope shows 全局 badge and no sync button.
  await app.press("id:memory-scope-hub");
  await app.waitUntil(
    () => app.accessibility("id:memory-scope-hub")?.selected === true,
    { timeout: 10000 },
  );
  expect(app.texts("id:memory-kept-section").join("\n")).toContain("只展示真实已耗时");
  expect(app.texts("id:memory-kept-section").join("\n")).toContain("全局");
  expect(app.texts("id:memory-kept-section").join("\n")).not.toContain("同步到其他项目");
  expect(app.texts("id:memory-pending-section").join("\n")).toContain("暂无待确认候选。");
  expect(app.enabled("id:memory-keep-all")).toBe(false);

  // Project scope filters candidates and shows 同步到其他项目 for non-global kept items.
  await app.press("id:memory-scope-factory-1");
  await app.waitUntil(
    () => app.accessibility("id:memory-scope-factory-1")?.selected === true,
    { timeout: 10000 },
  );
  expect(app.texts("id:memory-pending-section").join("\n")).toContain("偏好留白多一点");
  expect(app.texts("id:memory-pending-section").join("\n")).not.toContain("预览链接优先给局域网直连");
  expect(app.texts("id:memory-kept-section").join("\n")).toContain("喜欢简洁排版");
  expect(app.texts("id:memory-kept-section").join("\n")).not.toContain("先给结论和效果");

  expect(app.shows("id:memory-sync-kept-factory-1-0-factory-2")).toBe(true);
  // Global scope is not offered as an "other project" sync target.
  expect(app.shows("id:memory-sync-kept-factory-1-0-hub")).toBe(false);
  await app.press("id:memory-sync-kept-factory-1-0-factory-2");
  await app.waitUntil(
    () => app.texts("id:memory-panel-notice").join("\n").includes("未在来源项目中找到"),
    { timeout: 10000 },
  );
  // No matching record -> port.adopt never invoked (no fake local-only sync).
  expect(app.texts("id:exit-port-log").join("")).not.toContain("采纳条目:");
  expect(app.texts("id:console-header-title")).toEqual(["记忆与经验"]);
});

test("memoryMcpStatusText reports ready, unavailable and unknown states honestly", () => {
  expect(memoryMcpStatusText(true)).toContain("可用");
  expect(memoryMcpStatusText(true)).toContain("stdio");
  expect(memoryMcpStatusText(false)).toContain("未就绪");
  expect(memoryMcpStatusText(false)).not.toContain("可用");
  expect(memoryMcpStatusText(undefined)).toContain("未提供");
  expect(memoryMcpStatusText(undefined)).not.toContain("可用");
});

test("MemoryPanel full page wires real MCP three states and command hints per scope, and keeps drawer wiring", async () => {
  const app = await open(ENTRY, {
    ...WIDE,
    storage: { "mstar.p2.fullConsoleCapture": "1" },
  });
  await app.waitUntil(
    () => app.shows("id:workbench-topbar") && app.shows("id:scene-actor-select-p2-orche"),
    { timeout: 20000 },
  );

  await app.press("id:rail-item-memory");
  await app.waitUntil(() => app.shows("id:memory-panel"), { timeout: 10000 });
  expect(app.texts("id:memory-denoise-hint").join("\n")).toContain("已去噪：仅沉淀规矩/决定/纠偏");
  expect(app.texts("id:memory-version-status").join("\n")).toContain("0.4.0");

  // Scope factory-1: binary ready + real command hint + live connection from sceneIr().memories.
  await app.press("id:memory-scope-factory-1");
  await app.waitUntil(
    () => app.accessibility("id:memory-scope-factory-1")?.selected === true,
    { timeout: 10000 },
  );
  expect(app.texts("id:memory-mcp-status").join("\n")).toBe("mstar-factory-mind MCP：可用（stdio）");
  expect(app.texts("id:memory-mcp-hint").join("\n")).toBe("mstar-factory-mind --stdio --factory factory-1");
  expect(app.texts("id:memory-version-status").join("\n")).toContain("实时已连接");

  // Scope factory-2: binary unavailable -> 未就绪, never 可用.
  await app.press("id:memory-scope-factory-2");
  await app.waitUntil(
    () => app.accessibility("id:memory-scope-factory-2")?.selected === true,
    { timeout: 10000 },
  );
  expect(app.texts("id:memory-mcp-status").join("\n")).toBe("mstar-factory-mind MCP：未就绪");
  expect(app.texts("id:memory-mcp-status").join("\n")).not.toContain("可用");
  expect(app.texts("id:memory-mcp-hint").join("\n")).toBe("stdio 接入命令未提供");

  // Hub scope omits mcpBinaryAvailable in IR -> honest 状态未提供 third state.
  await app.press("id:memory-scope-hub");
  await app.waitUntil(
    () => app.accessibility("id:memory-scope-hub")?.selected === true,
    { timeout: 10000 },
  );
  expect(app.texts("id:memory-mcp-status").join("\n")).toBe("mstar-factory-mind MCP：状态未提供");
  // Layer 1 boss surface keeps raw Mindcore jargon out (shared console contract).
  expect(app.texts().join("\n")).not.toContain("Mindcore");

  await app.press("id:memory-scope-factory-1");
  await app.press("id:detail-mode-toggle");
  await app.waitUntil(() => app.accessibility("id:detail-mode-toggle")?.selected === true, { timeout: 10000 });
  await app.press("id:rail-item-canvas");
  await app.waitUntil(() => app.shows("id:scene-actor-select-p2-orche"), { timeout: 10000 });
  await enterSubCanvas(app, "p2-orche");
  await app.waitUntil(() => app.shows("id:scene-memory-select-factory-1"), { timeout: 10000 });
  await app.press("id:scene-memory-select-factory-1");
  await app.waitUntil(() => app.shows("id:memory-panel-drawer"), { timeout: 10000 });

  expect(app.texts("id:memory-denoise-hint").join("\n")).toContain("已去噪：仅沉淀规矩/决定/纠偏");
  expect(app.texts("id:memory-version-status").join("\n")).toContain("Mindcore 0.4.0");
  expect(app.texts("id:memory-mcp-status").join("\n")).toContain("mstar-factory-mind MCP：");
});
