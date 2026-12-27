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

test("catalog tier renders real selectable rows, disabled host-managed rows, meta panel and close actions", async () => {
  const app: App = await ready();
  expect(app.layout("id:model-drawer")?.width).toBe(364);
  expect(app.accessibility("id:model-drawer")?.role).toBe("dialog");
  expect(app.texts()).toContain("模型与 Provider");
  expect(app.texts()).toContain("驱动引擎：Claude Code · 完整模型目录");
  expect(app.texts()).toContain("可选 Provider");
  expect(app.texts()).toContain("宿主账号托管 · 只读");
  expect(app.texts()).toContain("不可选为覆盖 ID");
  expect(app.texts()).toContain("只读元信息 · 当前版本暂不支持覆盖");
  expect(app.texts()).toContain("上下文：200000");
  expect(app.texts()).toContain("工具调用");
  expect(app.texts()).toContain("推理强度：low / high");
  expect(app.texts()).toContain("已保存偏好");

  const managedId = "id:model-option-claude-host-sonnet-managed";
  expect(app.enabled(managedId)).toBe(false);
  expect(app.accessibility(managedId)).toMatchObject({ role: "radio", disabled: true });
  await expect(app.press(managedId)).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(app.texts()).toContain("none");

  await app.press("id:model-option-openai-gpt-5.2-mini");
  await app.waitUntil(() => app.texts().includes('{"provider":"openai","modelId":"gpt-5.2-mini"}'), {
    timeout: 10000,
  });
  expectCleanCopy(app.texts());

  await app.press("id:model-drawer-close");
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
  expect(app.count("role:radio")).toBe(0);

  await app.press("id:scenario-catalog-error");
  await app.waitUntil(() => app.shows("id:model-error"), { timeout: 10000 });
  expect(app.texts()).toContain("暂时无法读取模型目录");
  expect(app.shows("id:model-loading")).toBe(false);
  expect(app.shows("id:model-drawer-real-providers")).toBe(false);

  await app.press("id:scenario-catalog");
  await app.waitUntil(() => app.shows("id:model-option-openai-gpt-5.2"), { timeout: 10000 });
  expect(app.shows("id:model-error")).toBe(false);
  expectCleanCopy(app.texts());
});

test("host_managed provider is never selectable or passed as model.provider", async () => {
  const hostProvider: ExternalBrainProvider = {
    id: "claude-host",
    kind: "host_managed",
    displayName: "Claude 宿主账号",
    isDefault: false,
    models: [
      {
        modelId: "sonnet-managed",
        displayName: "Sonnet 托管",
        isDefault: true,
        capabilities: ["文本"],
        reasoningEfforts: [],
      },
    ],
  };
  const realProvider: ExternalBrainProvider = {
    id: "openai",
    kind: "real",
    displayName: "OpenAI",
    isDefault: true,
    models: hostProvider.models,
  };
  expect(selectableModel({ provider: hostProvider, model: hostProvider.models[0] })).toBeNull();
  expect(selectableModel({ provider: realProvider, model: hostProvider.models[0] })).toEqual({
    provider: "openai",
    modelId: "sonnet-managed",
  });
  const view = modelDrawerState({
    tier: "catalog",
    catalog: {
      providers: [realProvider, hostProvider],
      defaultProvider: "openai",
      defaultModel: "sonnet-managed",
      customizable: true,
      source: "test",
    },
    selected: null,
    sessionOpen: false,
    advertised: [],
    current: null,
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
  expect(app.texts()).toContain("驱动引擎：Claude Code · 仅默认模型");
  expect(app.texts()).toContain("deepseek-chat");
  expect(app.texts()).toContain("默认");
  expect(app.texts()).toContain("Provider：deepseek");
  expect(app.texts()).toContain(
    "当前驱动引擎直接沿用宿主默认配置运行，无需在此另行切换模型。这不是故障或异常状态。",
  );
  expect(app.texts()).toContain("使用默认：deepseek-chat");
  expect(app.texts().join("\n")).not.toContain("错误");
  expectCleanCopy(app.texts());
});

test("session_advertised renders pre-open calm copy and open-session advertised selection", async () => {
  const app = await ready();
  await app.press("id:scenario-session-closed");
  await app.waitUntil(() => app.shows("id:model-session-closed"), { timeout: 10000 });
  expect(app.texts()).toContain("驱动引擎：Claude Code · 会话通告");
  expect(app.texts()).toContain("会话尚未建立");
  expect(app.texts()).toContain("会话建立后自动读取模型");
  expect(app.texts()).toContain("Claude Code 会在打开会话后通告当前可用的模型列表与默认选择。");
  expectCleanCopy(app.texts());

  await app.press("id:scenario-session-open");
  await app.waitUntil(() => app.texts().includes("会话已打开 · 可用模型"), { timeout: 10000 });
  expect(app.texts()).toContain("当前会话模型");
  await app.press("id:model-option-session-model-b");
  await app.waitUntil(() => app.texts().includes('{"modelId":"session-model-b"}'), { timeout: 10000 });
  expect(app.texts()).toContain("当前会话：session-model-b");
  expectCleanCopy(app.texts());
});

test("unavailable renders clean engine-default copy with no model options", async () => {
  const app = await ready();
  await app.press("id:scenario-unavailable");
  await app.waitUntil(() => app.shows("id:model-unavailable"), { timeout: 10000 });
  expect(app.texts()).toContain("驱动引擎：Claude Code · 引擎默认");
  expect(app.texts()).toContain("使用引擎默认模型");
  expect(app.texts()).toContain(
    "Claude Code 当前未向控制台公开可选模型列表，任务将直接按引擎自身的默认模型配置执行。",
  );
  expect(app.count("role:radio")).toBe(0);
  expectCleanCopy(app.texts());
});
