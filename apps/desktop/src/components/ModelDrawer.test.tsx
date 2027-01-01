import { expect, open, test, type App } from "nsh/test";
import type { ExternalBrainProvider } from "../../../../packages/hub/src/external-brain-port.ts";
import { modelDrawerState, selectableModel } from "../model-catalog";
import { findForbiddenUiCopy } from "../console-state-v3";

const ENTRY = "./ModelDrawer.test-entry.tsx";
const DESKTOP = { platform: "macos", width: 720, height: 560 } as const;
const FORBIDDEN_COPY = ["Agents Hub", "大脑", "Foreman 脑"] as const;

function expectCleanCopy(texts: readonly string[]) {
  const joined = texts.join("\n");
  for (const word of FORBIDDEN_COPY) expect(joined).not.toContain(word);
  expect(findForbiddenUiCopy(joined)).toEqual([]);
  expect(/(?<!…)…(?!…)/.test(joined)).toBe(false);
  expect(joined.includes("无预选默认项")).toBe(false);
  expect(joined.includes("没有发送回复")).toBe(false);
}

async function ready() {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:model-drawer"), { timeout: 15000 });
  return app;
}

test("catalog tier renders real selectable rows, follow-default reset, meta panel and single close control", async () => {
  const app: App = await ready();
  expect(app.layout("id:model-drawer")?.width).toBe(364);
  expect(app.accessibility("id:model-drawer")?.role).toBe("dialog");
  for (const text of [
    "模型与 Provider", "驱动引擎：Claude Code · 完整模型目录", "可选 Provider", "宿主账号托管 · 只读",
    "不可选为覆盖 ID", "只读元信息 · 当前版本暂不支持覆盖", "上下文：200K", "工具调用", "推理强度：low / high",
    "已保存偏好", "跟随引擎默认", "由驱动引擎自动选择模型",
  ]) expect(app.texts()).toContain(text);
  expect(app.shows("id:model-drawer-close")).toBe(false);
  expect(app.accessibility("id:model-option-follow-default")).toMatchObject({
    role: "radio",
    checked: "false",
  });

  const managedId = "id:model-option-claude-host-sonnet-managed";
  expect(app.enabled(managedId)).toBe(false);
  expect(app.accessibility(managedId)).toMatchObject({ role: "radio", disabled: true });
  await expect(app.press(managedId)).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(app.texts()).toContain("none");

  await app.press("id:model-option-openai-gpt-5.2-mini");
  await app.waitUntil(() => app.texts().includes('{"provider":"openai","modelId":"gpt-5.2-mini"}'), { timeout: 10000 });
  expectCleanCopy(app.texts());

  await app.press("id:model-option-follow-default");
  await app.waitUntil(() => app.texts("id:drawer-last-select").join("") === "null", { timeout: 10000 });
  expect(app.accessibility("id:model-option-follow-default")).toMatchObject({ checked: "true" });

  expect(app.viewStyle("id:model-drawer-backdrop")?.effectiveOpacity).toBeCloseTo(0.75, 5);
  await app.press("id:model-drawer-backdrop", { position: { x: 24, y: 24 } });
  await app.waitUntil(() => !app.shows("id:model-drawer"), { timeout: 10000 });

  await app.press("id:drawer-reopen");
  await app.waitUntil(() => app.shows("id:model-drawer"), { timeout: 10000 });
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:model-drawer"), { timeout: 10000 });

  await app.press("id:drawer-reopen");
  await app.waitUntil(() => app.shows("id:model-drawer"), { timeout: 10000 });
  await app.press("id:model-drawer-done");
  await app.waitUntil(() => !app.shows("id:model-drawer"), { timeout: 10000 });
  expectCleanCopy(app.texts());
});

test("catalog tier renders loading and error states instead of blank provider groups", async () => {
  const app = await ready();
  await app.press("id:scenario-catalog-loading");
  await app.waitUntil(() => app.shows("id:model-loading"), { timeout: 10000 });
  expect(app.texts()).toContain("正在读取模型目录……");
  expect(app.shows("id:model-drawer-real-providers")).toBe(false);
  expect(app.shows("id:model-option-follow-default")).toBe(false);
  expect(app.count("role:radio")).toBe(0);

  await app.press("id:scenario-catalog-error");
  await app.waitUntil(() => app.shows("id:model-error"), { timeout: 10000 });
  expect(app.texts()).toContain("暂时无法读取模型目录");
  expect(app.shows("id:model-loading")).toBe(false);
  expect(app.shows("id:model-drawer-real-providers")).toBe(false);
  expect(app.shows("id:model-option-follow-default")).toBe(false);
  expect(app.shows("id:model-retry")).toBe(true);
  await app.press("id:model-retry");
  await app.waitUntil(() => app.texts("id:drawer-retry-count").join("") === "1", { timeout: 10000 });

  await app.press("id:toggle-retry");
  await app.waitUntil(() => !app.shows("id:model-retry"), { timeout: 10000 });
  await app.press("id:toggle-retry");
  await app.waitUntil(() => app.shows("id:model-retry"), { timeout: 10000 });

  await app.press("id:scenario-catalog");
  await app.waitUntil(() => app.shows("id:model-option-openai-gpt-5.2"), { timeout: 10000 });
  expect(app.shows("id:model-error")).toBe(false);
  expectCleanCopy(app.texts());
});

test("host_managed provider is never selectable or passed as model.provider", async () => {
  const hostProvider: ExternalBrainProvider = {
    id: "claude-host", kind: "host_managed", displayName: "Claude 宿主账号", isDefault: false,
    models: [{
      modelId: "sonnet-managed", displayName: "Sonnet 托管", isDefault: true,
      capabilities: ["文本"], reasoningEfforts: [],
    }],
  };
  const realProvider: ExternalBrainProvider = {
    id: "openai", kind: "real", displayName: "OpenAI", isDefault: true, models: hostProvider.models,
  };
  expect(selectableModel({ provider: hostProvider, model: hostProvider.models[0] })).toBeNull();
  expect(selectableModel({ provider: realProvider, model: hostProvider.models[0] })).toEqual({ provider: "openai", modelId: "sonnet-managed" });
  const view = modelDrawerState({
    tier: "catalog",
    catalog: {
      providers: [realProvider, hostProvider],
      defaultProvider: "openai", defaultModel: "sonnet-managed", customizable: true, source: "test",
    },
    selected: null, sessionOpen: false, advertised: [], current: null,
  });
  expect(view.kind).toBe("catalog");
  if (view.kind !== "catalog") return;
  expect(view.realProviders.map((provider) => provider.id)).toEqual(["openai"]);
  expect(view.managedProviders.map((provider) => provider.id)).toEqual(["claude-host"]);

  const app = await ready();
  const managedId = "id:model-option-claude-host-sonnet-managed";
  await app.waitUntil(() => app.shows(managedId), { timeout: 10000 });
  expect(app.enabled(managedId)).toBe(false);
  await expect(app.press(managedId)).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(app.texts()).toContain("none");
  expectCleanCopy(app.texts());
});

test("default_only renders calm default configuration copy without error styling", async () => {
  const app = await ready();
  await app.press("id:scenario-default");
  await app.waitUntil(() => app.shows("id:model-default-only"), { timeout: 10000 });
  for (const text of [
    "驱动引擎：Claude Code · 仅默认模型", "deepseek-chat", "默认", "Provider：deepseek",
    "当前驱动引擎直接沿用宿主默认配置运行，无需在此另行切换模型。",
    "使用默认：deepseek-chat",
  ]) expect(app.texts()).toContain(text);
  expect(app.texts().join("\n")).not.toContain("错误");
  expect(app.texts().join("\n")).not.toContain("这不是故障");
  expectCleanCopy(app.texts());
});

test("session_advertised renders pre-open calm copy and open-session advertised selection", async () => {
  const app = await ready();
  await app.press("id:scenario-session-closed");
  await app.waitUntil(() => app.shows("id:model-session-closed"), { timeout: 10000 });
  for (const text of [
    "驱动引擎：Claude Code · 会话通告", "会话尚未建立", "会话建立后自动读取模型",
    "Claude Code 会在打开会话后通告当前可用的模型列表与默认选择。",
  ]) expect(app.texts()).toContain(text);
  expectCleanCopy(app.texts());

  await app.press("id:scenario-session-open");
  await app.waitUntil(() => app.texts().includes("会话已打开 · 可用模型"), { timeout: 10000 });
  expect(app.texts()).toContain("当前会话模型");
  expect(app.accessibility("id:model-option-follow-default")).toMatchObject({ checked: "true" });
  await app.press("id:model-option-session-model-b");
  await app.waitUntil(() => app.texts().includes('{"modelId":"session-model-b"}'), { timeout: 10000 });
  expect(app.texts()).toContain("当前会话：session-model-b");
  expect(app.accessibility("id:model-option-follow-default")).toMatchObject({ checked: "false" });
  expect(app.accessibility("id:model-option-session-model-b")).toMatchObject({ checked: "true" });

  await app.press("id:model-option-follow-default");
  await app.waitUntil(() => app.texts("id:drawer-last-select").join("") === "null", { timeout: 10000 });
  expect(app.accessibility("id:model-option-follow-default")).toMatchObject({ checked: "true" });
  expect(app.accessibility("id:model-option-session-model-b")).toMatchObject({ checked: "false" });
  expectCleanCopy(app.texts());
});

test("unavailable renders clean engine-default copy with no model options", async () => {
  const app = await ready();
  await app.press("id:scenario-unavailable");
  await app.waitUntil(() => app.shows("id:model-unavailable"), { timeout: 10000 });
  for (const text of [
    "驱动引擎：Claude Code · 引擎默认", "使用引擎默认模型",
    "Claude Code 当前未向控制台公开可选模型列表，任务将直接按引擎自身的默认模型配置执行。",
  ]) expect(app.texts()).toContain(text);
  expect(app.count("role:radio")).toBe(0);
  expectCleanCopy(app.texts());
});

test("ContextHandoffModal summarizes in L1, exposes L2 details, uses em dash for missing handoff and closes from scrim", async () => {
  const app: App = await ready();
  await app.press("id:model-drawer-done");
  await app.waitUntil(() => !app.shows("id:model-drawer"), { timeout: 10000 });

  await app.press("id:context-open");
  await app.waitUntil(() => app.shows("id:context-handoff-modal"), { timeout: 10000 });
  expect(app.accessibility("id:context-handoff-modal")?.role).toBe("dialog");
  for (const idx of [1, 2, 3, 4]) {
    expect(app.shows(`id:context-segment-${idx}`)).toBe(true);
    expect(app.layout(`id:context-segment-${idx}`)!.height).toBeGreaterThan(30);
  }
  for (const friendly of ["当前上下文概览", "工作方式", "交接摘要", "最近的对话", "本轮新增"]) {
    expect(app.texts()).toContain(friendly);
  }
  const l1Modal = app.layout("id:context-handoff-modal")!;
  const l1Last = app.layout("id:context-segment-4")!;
  expect(l1Modal.height).toBeLessThan(0.86 * (DESKTOP.height - 32));
  expect(l1Modal.y + l1Modal.height - (l1Last.y + l1Last.height)).toBeLessThan(40);
  const l1 = app.texts().join("\n");
  for (const hidden of ["0.6E", "hub_inbox", "owner-decisions.md", "0 B", "交接头体积"]) {
    expect(l1).not.toContain(hidden);
  }

  await app.press("id:context-detail");
  await app.waitUntil(() => app.texts().join("\n").includes("hub_inbox"), { timeout: 10000 });
  const l2 = app.texts().join("\n");
  for (const shown of ["0.6E", "hub_inbox", "owner-decisions.md", "交接头体积：—"]) {
    expect(l2).toContain(shown);
  }
  expect(l2.split("交接头体积").length - 1).toBe(1);
  expect(app.texts("id:context-segment-2").join("\n")).toContain("交接头体积：—");
  for (const idx of [1, 3, 4]) {
    expect(app.texts(`id:context-segment-${idx}`).join("\n")).not.toContain("交接头体积");
  }
  expect(l2).not.toContain("0 B");
  const l2Modal = app.layout("id:context-handoff-modal")!;
  expect(l2Modal.y).toBeGreaterThanOrEqual(0);
  expect(l2Modal.y + l2Modal.height).toBeLessThanOrEqual(DESKTOP.height);
  const l2LastBefore = app.layout("id:context-segment-4")!.y;
  await app.scroll("id:context-handoff-scroll", 400);
  await app.waitUntil(() => app.layout("id:context-segment-4")!.y < l2LastBefore, { timeout: 10000 });

  await app.press("id:context-bytes");
  await app.waitUntil(() => app.texts().join("\n").includes("交接头体积：2048 B"), { timeout: 10000 });
  expect(app.texts("id:context-segment-2").join("\n")).toContain("交接头体积：2048 B");
  for (const idx of [1, 3, 4]) {
    expect(app.texts(`id:context-segment-${idx}`).join("\n")).not.toContain("交接头体积");
  }

  await app.press("id:context-detail");
  await app.waitUntil(() => app.texts().join("\n").includes("工作方式"), { timeout: 10000 });
  expect(app.texts().join("\n")).not.toContain("交接头体积");

  await app.press("id:context-handoff-backdrop", { position: { x: 16, y: 16 } });
  await app.waitUntil(() => !app.shows("id:context-handoff-modal"), { timeout: 10000 });
  expectCleanCopy(app.texts());
});
