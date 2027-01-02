import { expect, open, test, type App } from "nsh/test";
import theme from "../../theme.json";
import { findForbiddenUiCopy, l2FeedbackFromAcknowledgeResult, projectUnifiedL2Cards } from "../console-state-v3";
import { insertMentionAt } from "./HubAssistantPanel";

const hex8 = (hex: string) => (hex.length === 7 ? `${hex}ff` : hex);
const tokenBackground = (name: "positive" | "warn" | "danger") =>
  [theme.cssVars.dark[name], theme.cssVars.light[name]].map((hex) => hex8(hex).toLowerCase());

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

function expectCleanCopy(texts: readonly string[], allow: readonly string[] = []) {
  const joined = texts.join("\n");
  for (const word of FORBIDDEN_COPY) {
    expect(joined.toLowerCase()).not.toContain(word.toLowerCase());
  }
  expect(findForbiddenUiCopy(joined).filter((hit) => !allow.includes(hit))).toEqual([]);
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

function candidateInsideMenu(app: App, testID: string): boolean {
  const menu = app.layout("id:hub-mention-menu");
  const item = app.layout(testID);
  if (menu === null || item === null) return false;
  return (
    !item.hidden &&
    !item.clipped &&
    item.y >= menu.y - 1 &&
    item.y + item.height <= menu.y + menu.height + 1
  );
}

async function openMentionMenu(app: App) {
  await app.press("id:probe-focus-composer");
  await app.paste("id:hub-composer-input", { text: "@" });
  await app.waitUntil(() => app.shows("id:hub-mention-menu"), { timeout: 10000 });
}

async function confirmL2(app: App, cardId: string, optionId: string) {
  await app.press(`id:l2-option-${cardId}-${optionId}`);
  await app.waitUntil(() => app.enabled(`id:l2-confirm-${cardId}`), { timeout: 10000 });
  await app.press(`id:l2-confirm-${cardId}`);
  await app.waitUntil(() => app.shows(`id:l2-record-${cardId}`), { timeout: 10000 });
}

test("welcome guide uses the current assistantName while default stays 小星", async () => {
  const app = await ready();
  await app.press("id:probe-empty-timeline");
  await app.waitUntil(() => app.shows("id:hub-welcome-guide"), { timeout: 10000 });
  expect(app.texts("id:hub-welcome-guide").join("\n")).toContain("你好，我是小星");

  await app.press("id:assistant-rename-trigger");
  await app.waitUntil(() => app.shows("id:assistant-rename-input"), { timeout: 10000 });
  await app.clear("id:assistant-rename-input");
  await app.paste("id:assistant-rename-input", { text: "星仔" });
  await app.press("id:assistant-rename-save");
  await app.waitUntil(
    () => app.texts("id:hub-welcome-guide").join("\n").includes("你好，我是星仔"),
    { timeout: 5000 },
  );
  expect(app.texts("id:hub-welcome-guide").join("\n")).not.toContain("小星");
  expect(app.texts().join("\n")).not.toContain("小星");
});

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

test("header compresses to one ~56px layer", async () => {
  const app = await ready();
  const panel = app.layout("id:hub-assistant-panel")!;
  const stream = app.layout("id:hub-assistant-stream")!;
  expect(panel).not.toBeNull();
  expect(stream).not.toBeNull();
  expect(stream.y - panel.y).toBeLessThanOrEqual(72);

  const nameBox = app.layout("id:assistant-header-name")!;
  expect(nameBox).not.toBeNull();
  const nameCenter = nameBox.y + nameBox.height / 2;
  for (const id of ["zero-llm-gate-pill", "assistant-context-pill"]) {
    const box = app.layout(`id:${id}`);
    expect(box).not.toBeNull();
    expect(Math.abs(box!.y + box!.height / 2 - nameCenter)).toBeLessThanOrEqual(16);
  }
  expectCleanCopy(app.texts());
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

  const order = [idxUser1, idxL1, idxL2, idxAssistant, idxL2Perm, idxSnapshot];
  for (const idx of order) expect(idx).toBeGreaterThanOrEqual(0);
  for (let i = 1; i < order.length; i++) expect(order[i - 1]).toBeLessThan(order[i]);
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

  const order = [idxUserFirst, idxL1, idxUserLater, idxL2, idxUntimedL2];
  for (const idx of order) expect(idx).toBeGreaterThanOrEqual(0);
  for (let i = 1; i < order.length; i++) expect(order[i - 1]).toBeLessThan(order[i]);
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

  await confirmL2(app, "card-ci", "merge");
  expect(app.texts()).toContain("✓ 已记录拍板");
  expect(app.texts().join("\n")).toContain("本次选择已记录在当前会话。");
  expect(app.texts().join("\n")).not.toContain("MStar View");

  await app.press("id:probe-toggle-detail");
  await app.waitUntil(() => app.texts().includes("detail:on"), { timeout: 10000 });
  expect(app.texts().join("\n")).toContain("MStar View 同步桥接尚未接入");

  await confirmL2(app, "card-perm", "allow");
  expect(app.texts().join("\n")).toContain("已记录至 owner-decisions.md，与浏览器 MStar View 同步。");

  await app.press("id:l2-jump-card-ci");
  await app.waitUntil(() => app.texts().includes("jump:node-ci-1"), { timeout: 10000 });
});

test("confirming L2 returns keyboard focus to composer and focusComposerSeq focuses it", async () => {
  const app = await ready();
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
  for (const idx of [1, 2, 3, 4]) {
    expect(app.shows(`id:context-segment-${idx}`)).toBe(true);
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

test("@ autocomplete lists candidate fields and supports ArrowDown/ArrowUp/Enter/Esc and click fill", async () => {
  const app = await ready();
  expect(app.shows("id:hub-mention-menu")).toBe(false);

  await openMentionMenu(app);

  for (const alias of ["factory-ui", "mini-runner", "guest-shell", "ops-lead"]) {
    expect(app.shows(`id:mention-candidate-${alias}`)).toBe(true);
    expect(app.shows(`id:mention-dot-${alias}`)).toBe(true);
  }
  expect(app.texts()).toContain("@factory-ui");
  expect(app.texts()).toContain("受管");
  expect(app.texts()).toContain("已认领");
  expect(app.texts()).toContain("只读");
  expect(app.texts()).toContain("接管中");
  expect(app.texts()).toContain("画布与交互实现");
  expect(app.texts().join("\n")).toContain("t1tr · mstar-factory · 本机电脑");
  expect(app.texts()).toContain("↑↓ · Enter · Esc");
  expectCleanCopy(app.texts());

  expect(app.accessibility("id:mention-candidate-factory-ui")?.selected).toBe(true);
  await app.keyboard.press("down");
  await app.waitUntil(
    () => app.accessibility("id:mention-candidate-mini-runner")?.selected === true,
    { timeout: 10000 },
  );
  await app.keyboard.press("up");
  await app.waitUntil(
    () => app.accessibility("id:mention-candidate-factory-ui")?.selected === true,
    { timeout: 10000 },
  );

  await app.keyboard.press("down");
  await app.waitUntil(
    () => app.accessibility("id:mention-candidate-mini-runner")?.selected === true,
    { timeout: 10000 },
  );
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.value("id:hub-composer-input") === "@mini-runner ", { timeout: 10000 });
  await app.waitUntil(() => app.texts().includes("mention:mini-runner"), { timeout: 10000 });
  expect(app.shows("id:hub-mention-menu")).toBe(false);

  await app.keyboard.press("escape");
  await app.clear("id:hub-composer-input");
  await app.paste("id:hub-composer-input", { text: "@" });
  await app.waitUntil(() => app.shows("id:hub-mention-menu"), { timeout: 10000 });
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:hub-mention-menu"), { timeout: 10000 });
  expect(app.value("id:hub-composer-input")).toBe("@");

  await app.paste("id:hub-composer-input", { text: "ops" });
  await app.waitUntil(() => app.shows("id:mention-candidate-ops-lead"), { timeout: 10000 });
  expect(app.shows("id:mention-candidate-factory-ui")).toBe(false);
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.value("id:hub-composer-input") === "@ops-lead ", { timeout: 10000 });

  await app.clear("id:hub-composer-input");
  await app.paste("id:hub-composer-input", { text: "检查 @guest" });
  await app.waitUntil(() => app.shows("id:mention-candidate-guest-shell"), { timeout: 10000 });
  await app.press("id:mention-candidate-guest-shell");
  await app.waitUntil(() => app.value("id:hub-composer-input") === "检查 @guest-shell ", { timeout: 10000 });
  await app.waitUntil(() => app.texts().includes("mention:guest-shell"), { timeout: 10000 });
  expectCleanCopy(app.texts());

  await app.clear("id:hub-composer-input");
  await app.paste("id:hub-composer-input", { text: "@" });
  await app.waitUntil(() => app.shows("id:hub-mention-menu"), { timeout: 10000 });
  await app.keyboard.press("up");
  await app.waitUntil(
    () => app.accessibility("id:mention-candidate-vps-relay")?.selected === true,
    { timeout: 10000 },
  );
  await app.waitUntil(
    () =>
      app.shows("id:mention-candidate-vps-relay") &&
      app.shows("id:mention-dot-vps-relay") &&
      app.shows("id:mention-duty-vps-relay") &&
      app.shows("id:mention-meta-vps-relay") &&
      candidateInsideMenu(app, "id:mention-candidate-vps-relay"),
    { timeout: 10000 },
  );
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.value("id:hub-composer-input") === "@vps-relay ", { timeout: 10000 });
});

test("@mention insertion keeps the caret at the token position instead of value.length", () => {
  const first = insertMentionAt("请检查 @fa 再继续", 7, "factory-ui");
  expect(first.text).toBe("请检查 @factory-ui  再继续");
  expect(first.cursor).toBe(16);
  expect(first.cursor).toBeLessThan(first.text.length);

  const second = insertMentionAt("请检查 @factory-ui  @mi 再继续", 21, "mini-runner");
  expect(second.text).toBe("请检查 @factory-ui  @mini-runner  再继续");
  expect(second.cursor).toBe(31);
  expect(second.cursor).toBeLessThan(second.text.length);
});

test("mention menu scrolls and keeps the 7th candidate vps-relay visible for pointer selection", async () => {
  const app = await ready();
  await openMentionMenu(app);

  for (const alias of [
    "factory-ui",
    "mini-runner",
    "guest-shell",
    "ops-lead",
    "mini-visual",
    "mgr-review",
    "vps-relay",
  ]) {
    expect(app.count(`id:mention-candidate-${alias}`)).toBe(1);
  }

  await app.scroll("id:hub-mention-menu", 300);
  await app.waitUntil(
    () =>
      app.shows("id:mention-candidate-vps-relay") &&
      app.shows("id:mention-dot-vps-relay") &&
      app.shows("id:mention-duty-vps-relay") &&
      app.shows("id:mention-meta-vps-relay") &&
      candidateInsideMenu(app, "id:mention-candidate-vps-relay"),
    { timeout: 10000 },
  );
  expect(app.accessibility("id:mention-candidate-vps-relay")?.selected).toBe(false);
  await app.press("id:mention-candidate-vps-relay");
  await app.waitUntil(() => app.value("id:hub-composer-input") === "@vps-relay ", { timeout: 10000 });
  expect(app.shows("id:hub-mention-menu")).toBe(false);
});

test("four-path safe routing feedback renders direct pulse, inline claim, takeover defer and explicit rejection", async () => {
  const app = await ready();

  await app.press("id:probe-route-direct");
  await app.waitUntil(() => app.shows("id:route-notice-direct"), { timeout: 10000 });
  expect(app.texts()).toContain("已送达 @factory-ui");
  expect(app.texts()).toContain("已写入协作记录，并在画布高亮目标。");
  expect(app.shows("id:route-notice-pulse")).toBe(true);

  await app.press("id:probe-route-unadopted");
  await app.waitUntil(() => app.shows("id:route-notice-unadopted"), { timeout: 10000 });
  expect(app.shows("id:route-notice-direct")).toBe(false);
  expect(app.texts().join("\n")).toContain("已拦截：@guest-shell 尚未认领（只读）");
  await app.press("id:route-adopt-and-send");
  await app.waitUntil(() => app.texts().includes("adopt:guest-shell"), { timeout: 10000 });

  await app.press("id:probe-route-takeover");
  await app.waitUntil(() => app.shows("id:route-notice-taking-over"), { timeout: 10000 });
  const takingL1 = app.texts("id:route-notice-text").join("\n");
  expect(takingL1).toContain("对方正在被你亲自处理，消息已暂缓。");
  expect(takingL1).not.toContain("TAKING_OVER");
  expect(app.texts().join("\n")).not.toContain("TAKING_OVER");
  expectCleanCopy(app.texts());
  await app.press("id:route-follow-up-alias");
  await app.waitUntil(() => app.texts().includes("follow:ops-lead"), { timeout: 10000 });
  expect(app.value("id:hub-composer-input")).toBe("@ops-lead 跟进 ");

  await app.press("id:probe-route-unknown");
  await app.waitUntil(() => app.shows("id:route-notice-unknown"), { timeout: 10000 });
  expect(app.texts().join("\n")).toContain("未发送：找不到 @ghost-x");
  expect(app.texts().join("\n")).toContain("不会猜测目标");
  await app.press("id:route-suggest-mini-runner");
  await app.waitUntil(() => app.value("id:hub-composer-input") === "@mini-runner ", { timeout: 10000 });

  await app.press("id:probe-route-ambiguous");
  await app.waitUntil(() => app.shows("id:route-notice-ambiguous"), { timeout: 10000 });
  expect(app.texts().join("\n")).toContain("存在多个匹配目标");
  expect(app.texts().join("\n")).toContain("无法确定唯一目标，不会猜测发送对象");

  await app.press("id:probe-route-send-failed");
  await app.waitUntil(() => app.shows("id:route-notice-send-failed"), { timeout: 10000 });
  expect(app.texts("id:route-notice-title").join("")).toBe("未发送：@factory-ui 投递未完成");
  expect(app.texts().join("\n")).toContain("未发送：@factory-ui 投递未完成");
  const sendFailedL1 = app.texts("id:route-notice-text").join("\n");
  expect(sendFailedL1).toContain("目标别名已匹配，但投递未完成，请稍后重试。");
  expect(sendFailedL1).not.toContain("IO_FAILED");
  expect(app.texts().join("\n")).not.toContain("IO_FAILED");
  expect(app.texts().join("\n")).not.toContain("找不到 @factory-ui");
  expect(app.shows("id:route-suggest-factory-ui")).toBe(false);
  expectCleanCopy(app.texts());

  await app.press("id:probe-toggle-detail");
  await app.waitUntil(() => app.texts().includes("detail:on"), { timeout: 10000 });
  await app.press("id:probe-route-taking-over");
  await app.waitUntil(
    () => app.texts("id:route-notice-text").join("\n").includes("TAKING_OVER"),
    { timeout: 5000 },
  );
  expect(app.texts("id:route-notice-text").join("\n")).toContain("对方正在被接管");
  await app.press("id:probe-route-send-failed");
  await app.waitUntil(
    () => app.texts("id:route-notice-text").join("\n").includes("IO_FAILED"),
    { timeout: 5000 },
  );
  expect(app.texts("id:route-notice-text").join("\n")).toContain("目标别名已匹配");
  await app.press("id:probe-toggle-detail");
  await app.waitUntil(() => app.texts().includes("detail:off"), { timeout: 10000 });
});

test("HubSettingsView settings-hc-label-sync defaults on, toggles off and calls onChangeHcLabelSync", async () => {
  const app = await ready();
  await app.press("id:probe-settings-toggle");
  await app.waitUntil(() => app.shows("id:hub-settings-view"), { timeout: 10000 });
  await app.waitUntil(() => app.shows("id:settings-unified-page"), { timeout: 10000 });
  expect(app.shows("id:settings-hc-label-sync")).toBe(false);
  await app.press("id:settings-advanced-toggle");
  await app.waitUntil(() => app.shows("id:settings-hc-label-sync"), { timeout: 10000 });

  expect(app.texts()).toContain("默认自动同步至 hc label");
  expect(app.accessibility("id:settings-hc-label-sync")).toMatchObject({
    role: "switch",
    checked: "true",
  });
  expect(app.texts("id:settings-hc-sync-state")).toEqual(["已开启"]);

  await app.press("id:settings-hc-label-sync");
  await app.waitUntil(
    () => app.accessibility("id:settings-hc-label-sync")?.checked === "false",
    { timeout: 10000 },
  );
  await app.waitUntil(() => app.texts().includes("sync:false"), { timeout: 10000 });
  expect(app.texts("id:settings-hc-sync-state")).toEqual(["已关闭"]);
  expect(app.texts().join("\n")).toContain("开启同步");

  await app.press("id:settings-hc-label-sync");
  await app.waitUntil(
    () => app.accessibility("id:settings-hc-label-sync")?.checked === "true",
    { timeout: 10000 },
  );
  await app.waitUntil(() => app.texts().includes("sync:true"), { timeout: 10000 });
  expect(app.texts("id:settings-hc-sync-state")).toEqual(["已开启"]);
  expect(app.texts().join("\n")).toContain("关闭同步");
  expectCleanCopy(app.texts(), ["DesignMe"]);
});

test("assistant connection dot reflects online, degraded and offline states", async () => {
  const app = await ready();
  const dotBackground = () =>
    (app.viewStyle("id:assistant-connection-dot")?.backgroundColor ?? "").toLowerCase();
  expect(app.accessibility("id:assistant-connection-dot")?.label).toBe("在线");
  expect(tokenBackground("positive")).toContain(dotBackground());

  await app.press("id:probe-connection-degraded");
  await app.waitUntil(
    () => app.accessibility("id:assistant-connection-dot")?.label === "部分功能受限",
    { timeout: 10000 },
  );
  expect(app.accessibility("id:assistant-connection-dot")?.label).not.toBe("在线");
  expect(tokenBackground("warn")).toContain(dotBackground());

  await app.press("id:probe-connection-offline");
  await app.waitUntil(
    () => app.accessibility("id:assistant-connection-dot")?.label === "未连接",
    { timeout: 10000 },
  );
  expect(app.accessibility("id:assistant-connection-dot")?.label).not.toBe("在线");
  expect(tokenBackground("danger")).toContain(dotBackground());
  expectCleanCopy(app.texts());
});

test("L2 pending count matches open cards through zero-preselection confirm and live card replacement", async () => {
  const app = await ready();
  expect(app.texts("id:l2-pending-count")).toEqual(["2 项待拍板"]);
  expect(app.enabled("id:l2-confirm-card-ci")).toBe(false);
  expect(app.enabled("id:l2-confirm-card-perm")).toBe(false);

  await confirmL2(app, "card-ci", "merge");
  await app.waitUntil(() => app.texts("id:l2-pending-count")[0] === "1 项待拍板", { timeout: 10000 });
  await confirmL2(app, "card-perm", "deny");
  await app.waitUntil(() => !app.shows("id:l2-pending-count"), { timeout: 10000 });

  await app.press("id:probe-same-minute");
  await app.waitUntil(() => app.texts("id:l2-pending-count")[0] === "2 项待拍板", { timeout: 10000 });
  expectCleanCopy(app.texts());
});

test("jump-to-L2 reveals the same off-screen card repeatedly in a long timeline", async () => {
  const app = await ready();
  await app.press("id:probe-long-l2");
  await app.waitUntil(
    () => app.texts().join("\n").includes("长对话历史消息 1") && app.layout("id:l2-card-card-long-bottom") !== null,
    { timeout: 10000 },
  );
  const visibleInStream = () => {
    const stream = app.layout("id:hub-assistant-stream");
    const card = app.layout("id:l2-card-card-long-bottom");
    if (stream === null || card === null) return false;
    return card.y >= stream.y - 1 && card.y + card.height <= stream.y + stream.height + 1;
  };
  expect(visibleInStream()).toBe(false);

  await app.press("id:probe-jump-l2");
  await app.waitUntil(visibleInStream, { timeout: 3000 });
  expect(visibleInStream()).toBe(true);

  for (let i = 0; i < 10 && visibleInStream(); i++) {
    await app.scroll("id:hub-assistant-stream", -600);
  }
  if (visibleInStream()) {
    for (let i = 0; i < 10 && visibleInStream(); i++) {
      await app.scroll("id:hub-assistant-stream", 600);
    }
  }
  expect(visibleInStream()).toBe(false);

  await app.press("id:probe-jump-l2");
  await app.waitUntil(visibleInStream, { timeout: 3000 });
  expect(visibleInStream()).toBe(true);
});

test("jump-to-L2 reveals an off-screen card on the first mount after the panel was closed", async () => {
  const app = await ready();
  await app.press("id:probe-long-l2");
  await app.waitUntil(
    () => app.texts().join("\n").includes("长对话历史消息 1") && app.layout("id:l2-card-card-long-bottom") !== null,
    { timeout: 10000 },
  );
  await app.press("id:probe-close-panel");
  await app.waitUntil(() => app.layout("id:l2-card-card-long-bottom") === null, { timeout: 3000 });

  await app.press("id:probe-jump-l2");
  await app.waitUntil(() => app.layout("id:l2-card-card-long-bottom") !== null, { timeout: 10000 });
  const visibleInStream = () => {
    const stream = app.layout("id:hub-assistant-stream");
    const card = app.layout("id:l2-card-card-long-bottom");
    if (stream === null || card === null) return false;
    return card.y >= stream.y - 1 && card.y + card.height <= stream.y + stream.height + 1;
  };
  await app.waitUntil(visibleInStream, { timeout: 3000 });
  expect(visibleInStream()).toBe(true);
});

test("L2 card feedback model keeps failed cards un-resolved with selected option and retry, and never fakes success", () => {
  const sceneDecision = {
    id: "d-retry", factoryId: "f1", actorId: "a-1", targetAlias: "ops-lead", source: "outbox" as const,
    title: "发布审批", summary: "确认后发送给工头", options: [{ id: "ship", label: "同意发布" }], createdMs: 1,
  };
  const cards = projectUnifiedL2Cards([], [sceneDecision], { "d-retry": "ship" }, {}, {}, {
    "d-retry": l2FeedbackFromAcknowledgeResult(
      { ok: false, acknowledged: false, deliveredToOrche: false },
      "ship",
      "ops-lead",
    ),
  });
  const failedCard = cards[0]!;
  expect(failedCard.resolvedOptionId).toBeNull();
  expect(failedCard.selectedOptionId).toBe("ship");
  expect(failedCard.deliveryFeedback).toMatchObject({ state: "failed", text: "发送失败可重试", retryable: true });

  const deferredCards = projectUnifiedL2Cards(
    [], [sceneDecision], { "d-retry": "ship" },
    { "d-retry": { optionId: "ship", resolvedAt: "10:05" } }, {}, {
      "d-retry": l2FeedbackFromAcknowledgeResult(
        { ok: true, acknowledged: true, deliveredToOrche: false, deliveryCode: "TAKING_OVER" },
        "ship",
        "ops-lead",
      ),
    },
  );
  const deferredCard = deferredCards[0]!;
  expect(deferredCard.resolvedOptionId).toBe("ship");
  expect(deferredCard.deliveryFeedback).toMatchObject({
    state: "deferred",
    text: "已落账（对方接管中或未认领，暂缓发送）",
    retryable: true,
  });
  expect(findForbiddenUiCopy(deferredCard.deliveryFeedback!.text)).toEqual([]);
});
