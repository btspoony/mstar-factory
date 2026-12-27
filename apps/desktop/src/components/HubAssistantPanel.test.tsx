import { expect, open, test } from "nsh/test";
import { findForbiddenUiCopy } from "../console-state-v3";

const ENTRY = "./HubAssistantPanel.test-entry.tsx";
const DESKTOP = { platform: "macos", width: 520, height: 760 } as const;
const FORBIDDEN_COPY = [
  "Agents Hub",
  "大脑",
  "Foreman 脑",
  "designme.dev",
  "hc --keep",
  "/skill:",
] as const;

function expectCleanCopy(texts: readonly string[]) {
  const joined = texts.join("\n");
  for (const word of FORBIDDEN_COPY) {
    expect(joined.toLowerCase()).not.toContain(word.toLowerCase());
  }
  expect(findForbiddenUiCopy(joined)).toEqual([]);
  expect(/(?<!…)…(?!…)/.test(joined)).toBe(false);
  expect(joined.includes("无预选默认项")).toBe(false);
  expect(joined.includes("没有发送回复")).toBe(false);
  expect(joined).not.toContain("safe-note-tag");
  expect(joined).not.toContain("已整理成大白话");
  expect(joined).not.toContain("mstar-intent");
  expect(joined).not.toContain("INTENT_PAYLOAD_SECRET");
}

async function ready() {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:hub-assistant-panel"), { timeout: 15000 });
  return app;
}

test("renders single persistent thread with no New Chat action and Layer 1 boss copy", async () => {
  const app = await ready();
  const texts = app.texts();
  expect(texts).toContain("小星");
  expect(texts).not.toContain("一直在岗 · 同一主线");
  const joined = texts.join("\n");
  expect(joined).not.toContain("新建对话");
  expect(joined.toLowerCase()).not.toContain("new chat");
  expect(texts).toContain("已过滤 2 条播报");
  expect(joined).not.toContain("0 Token");
  expect(joined).not.toContain("0.6E");
  expect(joined).not.toContain("驱动引擎：");
  expect(texts).toContain("✓ 看板已同步");
  expect(texts).toContain("此刻全局速览");
  expectCleanCopy(texts);
});

test("interleaves user, L1 brief, L2 cards and snapshot in one timeline ordered by time", async () => {
  const app = await ready();
  const texts = app.texts();
  const idxUser1 = texts.indexOf("帮我看下当前待处理项");
  const idxL1 = texts.findIndex((t) => t.includes("可以直接查看结果"));
  const idxL2 = texts.indexOf("合并 CI 缓存键隔离补丁");
  const idxAssistant = texts.findIndex((t) => t.includes("已整理好 2 件事等你拿主意"));
  const idxL2Perm = texts.indexOf("跨目录复制字体资产需要授权");
  const idxSnapshot = texts.findIndex((t) => t.startsWith("2 件事等你拿主意") || t === "2 件事等你拿主意");

  for (const idx of [idxUser1, idxL1, idxL2, idxAssistant, idxL2Perm, idxSnapshot]) {
    expect(idx).toBeGreaterThanOrEqual(0);
  }
  expect(idxUser1).toBeLessThan(idxL1);
  expect(idxL1).toBeLessThan(idxL2);
  expect(idxL2).toBeLessThan(idxAssistant);
  expect(idxAssistant).toBeLessThan(idxL2Perm);
  expect(idxL2Perm).toBeLessThan(idxSnapshot);
  expect(app.shows("id:hub-snapshot-auto-summary")).toBe(true);
});

test("interleaves same-minute user, L1 and L2 items by sortAtMs and puts untimed L2 after timed items", async () => {
  const app = await ready();
  await app.press("id:probe-same-minute");
  await app.waitUntil(() => app.texts().includes("同分钟拍板决策卡"), { timeout: 10000 });
  const texts = app.texts();
  const idxUserFirst = texts.indexOf("同分钟用户首发消息");
  const idxL1 = texts.indexOf("同分钟助理简报回复");
  const idxUserLater = texts.indexOf("同分钟用户追问消息");
  const idxL2 = texts.indexOf("同分钟拍板决策卡");
  const idxUntimedL2 = texts.indexOf("无时间戳拍板卡");

  for (const idx of [idxUserFirst, idxL1, idxUserLater, idxL2, idxUntimedL2]) {
    expect(idx).toBeGreaterThanOrEqual(0);
  }
  expect(idxUserFirst).toBeLessThan(idxL1);
  expect(idxL1).toBeLessThan(idxUserLater);
  expect(idxUserLater).toBeLessThan(idxL2);
  expect(idxL2).toBeLessThan(idxUntimedL2);
  expect(app.shows("id:hub-snapshot-auto-summary")).toBe(true);
});

test("inline rename validates empty input, supports cancel, and saves valid names", async () => {
  const app = await ready();

  await app.press("id:assistant-rename-trigger");
  await app.waitUntil(() => app.shows("id:assistant-rename-input"), { timeout: 10000 });
  await app.clear("id:assistant-rename-input");
  await app.paste("id:assistant-rename-input", { text: "   " });
  await app.press("id:assistant-rename-save");
  await app.waitUntil(() => app.shows("id:assistant-rename-error"), { timeout: 10000 });
  expect(app.texts()).toContain("名字不能为空");
  expect(app.texts()).toContain("renamed:none");

  await app.press("id:assistant-rename-cancel");
  await app.waitUntil(() => app.shows("id:assistant-header-name"), { timeout: 10000 });
  expect(app.texts()).toContain("小星");
  expect(app.texts()).toContain("renamed:none");

  await app.press("id:assistant-rename-trigger");
  await app.waitUntil(() => app.shows("id:assistant-rename-input"), { timeout: 10000 });
  await app.clear("id:assistant-rename-input");
  await app.paste("id:assistant-rename-input", { text: "星河" });
  await app.press("id:assistant-rename-save");
  await app.waitUntil(() => app.texts().includes("renamed:星河"), { timeout: 10000 });
  expect(app.texts()).toContain("星河");
  expect(app.texts()).toContain("星河 · 阶段简报");
  expectCleanCopy(app.texts());
});

test("quiet guard starts collapsed and reveals expert gate log only in detailMode", async () => {
  const app = await ready();
  expect(app.shows("id:zero-llm-gate-log")).toBe(false);

  await app.press("id:zero-llm-gate-pill");
  await app.waitUntil(() => app.shows("id:zero-llm-gate-log"), { timeout: 10000 });
  expect(app.texts()).not.toContain("worker t3a1 (mstar-factory) -> running");
  expect(app.texts()).toContain("已自动收起一条琐碎状态播报");

  await app.press("id:zero-llm-gate-pill");
  await app.waitUntil(() => !app.shows("id:zero-llm-gate-log"), { timeout: 10000 });
  await app.press("id:probe-toggle-detail");
  await app.waitUntil(() => app.texts().includes("detail:on"), { timeout: 10000 });
  expect(app.texts()).toContain("零模型门禁 · 0 Token · 0.6E 上下文交接 · 已过滤 2 条");
  expect(app.texts()).toContain("上下文 · 0.6E 异步交接头");
  expect(app.shows("id:assistant-engine-capsule")).toBe(true);

  await app.press("id:zero-llm-gate-pill");
  await app.waitUntil(() => app.shows("id:zero-llm-gate-log"), { timeout: 10000 });
  expect(app.texts()).toContain("worker t3a1 (mstar-factory) -> running");
});

test("L2DecisionCard enforces zero preselection and boss sync copy, then expert fields in detailMode", async () => {
  const app = await ready();
  expect(app.enabled("id:l2-confirm-card-ci")).toBe(false);
  expect(app.accessibility("id:l2-option-card-ci-merge")).toMatchObject({
    role: "radio",
    checked: "false",
  });
  expect(app.texts()).toContain("等待选择");

  await app.press("id:l2-option-card-ci-merge");
  await app.waitUntil(() => app.enabled("id:l2-confirm-card-ci"), { timeout: 10000 });
  await app.press("id:l2-confirm-card-ci");
  await app.waitUntil(() => app.shows("id:l2-record-card-ci"), { timeout: 10000 });
  expect(app.texts()).toContain("✓ 已记录拍板");
  expect(app.texts().join("\n")).toContain("本次选择已记录在当前会话。");
  expect(app.texts().join("\n")).not.toContain("MStar View");

  await app.press("id:probe-toggle-detail");
  await app.waitUntil(() => app.texts().includes("detail:on"), { timeout: 10000 });
  expect(app.texts().join("\n")).toContain("MStar View 同步桥接尚未接入");

  await app.press("id:l2-option-card-perm-allow");
  await app.waitUntil(() => app.enabled("id:l2-confirm-card-perm"), { timeout: 10000 });
  await app.press("id:l2-confirm-card-perm");
  await app.waitUntil(() => app.shows("id:l2-record-card-perm"), { timeout: 10000 });
  expect(app.texts().join("\n")).toContain("已记录至 owner-decisions.md，与浏览器 MStar View 同步。");

  await app.press("id:l2-jump-card-ci");
  await app.waitUntil(() => app.texts().includes("jump:node-ci-1"), { timeout: 10000 });
});

test("confirming L2 returns keyboard focus to composer and focusComposerSeq focuses it", async () => {
  const app = await ready();
  // Move keyboard focus away from the composer first via the rename input.
  await app.press("id:assistant-rename-trigger");
  await app.waitUntil(() => app.shows("id:assistant-rename-input"), { timeout: 10000 });
  await app.paste("id:assistant-rename-input", { text: "临时名字" });
  await app.press("id:assistant-rename-cancel");
  await app.waitUntil(() => app.shows("id:hub-composer-input"), { timeout: 10000 });

  await app.press("id:l2-option-card-ci-merge");
  await app.waitUntil(() => app.enabled("id:l2-confirm-card-ci"), { timeout: 10000 });
  await app.press("id:l2-confirm-card-ci");
  await app.waitUntil(() => app.shows("id:l2-record-card-ci"), { timeout: 10000 });

  await app.keyboard.press("z");
  await app.waitUntil(() => app.value("id:hub-composer-input") === "z", { timeout: 10000 });

  await app.clear("id:hub-composer-input");
  await app.press("id:assistant-rename-trigger");
  await app.waitUntil(() => app.shows("id:assistant-rename-input"), { timeout: 10000 });
  await app.paste("id:assistant-rename-input", { text: "另一个输入框" });
  await app.press("id:probe-focus-composer");
  await app.keyboard.press("k");
  await app.waitUntil(() => app.value("id:hub-composer-input") === "k", { timeout: 10000 });
});

test("ContextHandoffModal renders all 4 segments when open and closes via button", async () => {
  const app = await ready();
  expect(app.shows("id:context-handoff-modal")).toBe(false);

  await app.press("id:assistant-context-pill");
  await app.waitUntil(() => app.shows("id:context-handoff-modal"), { timeout: 10000 });
  expect(app.accessibility("id:context-handoff-modal")?.role).toBe("dialog");
  expect(app.shows("id:context-segment-1")).toBe(true);
  expect(app.shows("id:context-segment-2")).toBe(true);
  expect(app.shows("id:context-segment-3")).toBe(true);
  expect(app.shows("id:context-segment-4")).toBe(true);
  for (const idx of [1, 2, 3, 4]) {
    const box = app.layout(`id:context-segment-${idx}`);
    expect(box).not.toBeNull();
    expect(box!.height).toBeGreaterThan(30);
  }
  expectCleanCopy(app.texts());

  await app.press("id:context-modal-close");
  await app.waitUntil(() => !app.shows("id:context-handoff-modal"), { timeout: 10000 });

  await app.press("id:assistant-context-pill");
  await app.waitUntil(() => app.shows("id:context-handoff-modal"), { timeout: 10000 });
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:context-handoff-modal"), { timeout: 10000 });
});

test("composer updates draft, sends messages, and detailMode capsules invoke callbacks", async () => {
  const app = await ready();
  expect(app.enabled("id:hub-composer-send")).toBe(false);
  expect(app.texts()).not.toContain("发送给小星");

  await app.paste("id:hub-composer-input", { text: "新增一项核查任务" });
  await app.waitUntil(() => app.enabled("id:hub-composer-send"), { timeout: 10000 });
  await app.press("id:hub-composer-send");
  await app.waitUntil(() => app.texts().includes("新增一项核查任务"), { timeout: 10000 });

  await app.press("id:probe-toggle-detail");
  await app.waitUntil(() => app.shows("id:assistant-engine-capsule"), { timeout: 10000 });
  await app.press("id:assistant-engine-capsule");
  await app.waitUntil(() => app.texts().includes("settings:1"), { timeout: 10000 });
});
