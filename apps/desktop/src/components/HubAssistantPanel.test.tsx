import { expect, open, test } from "nsh/test";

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
}

async function ready() {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:hub-assistant-panel"), { timeout: 15000 });
  return app;
}

test("renders single persistent thread with no New Chat action and clean copy", async () => {
  const app = await ready();
  const texts = app.texts();
  expect(texts).toContain("小星");
  expect(texts).toContain("唯一主线 · 永不新建");
  const joined = texts.join("\n");
  expect(joined).not.toContain("新建对话");
  expect(joined.toLowerCase()).not.toContain("new chat");
  expectCleanCopy(texts);
});

test("inline rename validates empty input, supports cancel, and saves valid names", async () => {
  const app = await ready();

  // Open rename -> empty input rejected
  await app.press("id:assistant-rename-trigger");
  await app.waitUntil(() => app.shows("id:assistant-rename-input"), { timeout: 10000 });
  await app.clear("id:assistant-rename-input");
  await app.paste("id:assistant-rename-input", { text: "   " });
  await app.press("id:assistant-rename-save");
  await app.waitUntil(() => app.shows("id:assistant-rename-error"), { timeout: 10000 });
  expect(app.texts()).toContain("名字不能为空");
  expect(app.texts()).toContain("renamed:none");

  // Cancel restores header with unchanged name
  await app.press("id:assistant-rename-cancel");
  await app.waitUntil(() => app.shows("id:assistant-header-name"), { timeout: 10000 });
  expect(app.texts()).toContain("小星");
  expect(app.texts()).toContain("renamed:none");

  // Valid rename saves and updates persona name across header & L1 attribution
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

test("zero-LLM gate pill starts collapsed and expands on press", async () => {
  const app = await ready();
  expect(app.shows("id:zero-llm-gate-log")).toBe(false);
  expect(app.texts()).toContain("零模型门禁 · 0 Token 已静默刷新 2 条 hc 状态");

  await app.press("id:zero-llm-gate-pill");
  await app.waitUntil(() => app.shows("id:zero-llm-gate-log"), { timeout: 10000 });
  expect(app.texts()).toContain("worker t3a1 (mstar-factory) -> running");
  expect(app.texts()).toContain("hub_outbox #12 L2 card-ci -> delivered");

  await app.press("id:zero-llm-gate-pill");
  await app.waitUntil(() => !app.shows("id:zero-llm-gate-log"), { timeout: 10000 });
});

test("L2DecisionCard enforces zero preselection and distinguishes disconnected vs synced confirmation copy", async () => {
  const app = await ready();
  expect(app.enabled("id:l2-confirm-card-ci")).toBe(false);
  expect(app.accessibility("id:l2-option-card-ci-merge")).toMatchObject({
    role: "radio",
    checked: "false",
  });
  expect(app.accessibility("id:l2-option-card-ci-hold")).toMatchObject({
    role: "radio",
    checked: "false",
  });
  expect(app.texts()).toContain("无预选默认项");

  await app.press("id:l2-option-card-ci-merge");
  await app.waitUntil(() => app.enabled("id:l2-confirm-card-ci"), { timeout: 10000 });
  expect(app.accessibility("id:l2-option-card-ci-merge")).toMatchObject({
    role: "radio",
    checked: "true",
  });

  await app.press("id:l2-confirm-card-ci");
  await app.waitUntil(() => app.shows("id:l2-record-card-ci"), { timeout: 10000 });
  expect(app.texts()).toContain("✓ 已记录拍板");
  expect(app.texts().join("\n")).toContain("本次选择已记录在当前会话；MStar View 同步桥接尚未接入。");
  expect(app.texts().join("\n")).not.toContain("已记录至 owner-decisions.md");
  expect(app.texts().join("\n")).toContain("批准合并");

  // Card confirmed with synced: true shows the owner-decisions.md + MStar View sync note.
  await app.press("id:l2-option-card-perm-allow");
  await app.waitUntil(() => app.enabled("id:l2-confirm-card-perm"), { timeout: 10000 });
  await app.press("id:l2-confirm-card-perm");
  await app.waitUntil(() => app.shows("id:l2-record-card-perm"), { timeout: 10000 });
  expect(app.texts().join("\n")).toContain("已记录至 owner-decisions.md，与浏览器 MStar View 同步。");

  // Jump button triggers onJumpNode
  await app.press("id:l2-jump-card-ci");
  await app.waitUntil(() => app.texts().includes("jump:node-ci-1"), { timeout: 10000 });
});

test("ContextHandoffModal renders all 4 segments when open and closes via button", async () => {
  const app = await ready();
  expect(app.shows("id:context-handoff-modal")).toBe(false);

  await app.press("id:assistant-context-pill");
  await app.waitUntil(() => app.shows("id:context-handoff-modal"), { timeout: 10000 });
  expect(app.accessibility("id:context-handoff-modal")?.role).toBe("dialog");
  expect(app.texts()).toContain("4 段上下文装配与 0.6E 异步交接头");
  expect(app.shows("id:context-segment-1")).toBe(true);
  expect(app.shows("id:context-segment-2")).toBe(true);
  expect(app.shows("id:context-segment-3")).toBe(true);
  expect(app.shows("id:context-segment-4")).toBe(true);
  for (const idx of [1, 2, 3, 4]) {
    const box = app.layout(`id:context-segment-${idx}`);
    expect(box).not.toBeNull();
    expect(box!.height).toBeGreaterThan(30);
  }
  expect(app.texts()).toContain("① 系统提示与工具（段内冻结）");
  expect(app.texts()).toContain("② 交接头（0.6E 后台异步更新）");
  expect(app.texts()).toContain("③ 最近轮次（换段完整保留）");
  expect(app.texts()).toContain("④ 本轮输入（Inbox 事件增量）");
  expectCleanCopy(app.texts());

  await app.press("id:context-modal-close");
  await app.waitUntil(() => !app.shows("id:context-handoff-modal"), { timeout: 10000 });

  await app.press("id:assistant-context-pill");
  await app.waitUntil(() => app.shows("id:context-handoff-modal"), { timeout: 10000 });
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:context-handoff-modal"), { timeout: 10000 });
});

test("composer updates draft, sends messages, and capsules invoke callbacks", async () => {
  const app = await ready();
  expect(app.enabled("id:hub-composer-send")).toBe(false);

  await app.paste("id:hub-composer-input", { text: "新增一项核查任务" });
  await app.waitUntil(() => app.enabled("id:hub-composer-send"), { timeout: 10000 });
  await app.press("id:hub-composer-send");
  await app.waitUntil(() => app.texts().includes("新增一项核查任务"), { timeout: 10000 });
  expect(app.texts()).toContain("已连接持久化 hub_inbox");

  await app.press("id:assistant-engine-capsule");
  await app.waitUntil(() => app.texts().includes("settings:1"), { timeout: 10000 });
});
