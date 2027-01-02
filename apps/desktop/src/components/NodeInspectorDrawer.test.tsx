import { expect, open, test, type App } from "nsh/test";
import { findForbiddenUiCopy } from "../console-state-v3";
import {
  buildAdoptExternalInput,
  buildIdentityUpsertInput,
  drawerFactoryChoices,
  drawerPrLinkLabel,
  factoryMcpStatusText,
  formatHarnessSummaryText,
  terminalTailDisplayText,
} from "./NodeInspectorDrawer";
import type { SceneActorIR } from "./scene-ir-contract";

const ENTRY = "./NodeInspectorDrawer.test-entry.tsx";
const DESKTOP = { platform: "macos", width: 520, height: 820 } as const;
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
}

async function ready() {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:node-inspector-drawer"), { timeout: 15000 });
  return app;
}

async function openTechDetails(app: App) {
  if (!app.shows("id:brief-tech-body")) {
    await app.press("id:brief-tech-toggle");
    await app.waitUntil(() => app.shows("id:brief-tech-body"), { timeout: 10000 });
  }
}

test("renders null when closed and closes on Escape key", async () => {
  const app = await ready();
  await app.press("id:harness-toggle-open");
  await app.waitUntil(() => !app.shows("id:node-inspector-drawer"), { timeout: 10000 });

  await app.press("id:harness-toggle-open");
  await app.waitUntil(() => app.shows("id:node-inspector-drawer"), { timeout: 10000 });

  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  expect(app.texts()).toContain("event:closed");
});

test("brief mode displays 5 boss elements, zero-preselection inline L2 card, and boss exit labels", async () => {
  const app = await ready();
  const texts = app.texts();

  expect(texts).toContain("研发主管 · inbox 原子写入");
  expect(texts).toContain("研发主管 · 已耗时 12:34");
  expect(texts).not.toContain("在 Herdr 中接管");
  expect(texts).not.toContain("在浏览器打开 MStar View");
  for (const id of [
    "id:inspector-tab-brief",
    "id:inspector-tab-mind",
    "id:brief-identity",
    "id:brief-conclusion",
    "id:brief-next-action",
    "id:brief-tech-toggle",
    "id:brief-exits",
    "id:brief-inline-l2",
    "id:inspector-close",
    "id:inspector-footer-close",
  ]) {
    expect(app.shows(id)).toBe(true);
  }
  for (const text of ["● 进行中", "12:34", "一句话结论", "下一步动作", "展开详情"]) expect(texts).toContain(text);
  const exitText = app.texts("id:inspector-footer-close").join(" ");
  expect(exitText).toContain("Esc");
  expect(exitText).toMatch(/退出|关闭/);
  expect(app.count("id:inspector-close")).toBe(1);
  expect(app.count("id:inspector-footer-close")).toBe(1);
  expect(app.count("id:mind-footer-close")).toBe(0);
  expect(app.shows("id:brief-tech-body")).toBe(false);
  expect(app.shows("id:external-terminal-tail-section")).toBe(false);
  expect(app.shows("id:project-mcp-status")).toBe(false);
  expect(app.shows("id:usage-view-section")).toBe(false);
  expect(app.shows("id:tool-call-update-section")).toBe(false);
  expect(app.enabled("id:l2-confirm-card-ci")).toBe(false);
  expect(app.accessibility("id:l2-option-card-ci-merge")).toMatchObject({
    role: "radio",
    checked: "false",
  });
  await app.press("id:l2-option-card-ci-merge");
  await app.waitUntil(() => app.enabled("id:l2-confirm-card-ci"), { timeout: 10000 });
  await app.press("id:l2-confirm-card-ci");
  await app.waitUntil(() => app.shows("id:l2-record-card-ci"), { timeout: 10000 });
  expect(app.texts()).toContain("event:l2-confirm:card-ci");
  expect(app.texts()).toContain("本次选择已记录在当前会话。");

  for (const id of ["id:brief-exits", "id:brief-open-mstar-view", "id:brief-takeover-herdr", "id:brief-jump-mind"]) {
    expect(app.shows(id)).toBe(true);
  }
  for (const text of ["打开在线预览", "我来亲自接手", "查看项目记住的偏好"]) expect(texts).toContain(text);

  await app.press("id:brief-open-mstar-view");
  await app.waitUntil(() => app.shows("id:inspector-action-notice"), { timeout: 10000 });
  expect(app.texts()).toContain("event:mstar-view:mstar-factory:t3a1");

  await app.press("id:brief-takeover-herdr");
  await app.waitUntil(() => app.texts().includes("event:herdr:hc://local/mstar-factory/t3a1"), {
    timeout: 10000,
  });

  expect(app.shows("id:brief-tech-toggle")).toBe(true);
  expect(app.shows("id:brief-tech-body")).toBe(false);
  expectCleanCopy(app.texts());
});

test("detailMode auto-expands technical details and takingOver switches button to 交还给团队", async () => {
  const app = await ready();
  expect(app.shows("id:brief-tech-body")).toBe(false);

  await app.press("id:harness-toggle-detail");
  await app.waitUntil(() => app.shows("id:brief-tech-body"), { timeout: 10000 });
  expect(app.accessibility("id:brief-tech-toggle")).toMatchObject({ expanded: true });
  expect(app.texts()).toContain("打开在线预览 · MStar View");
  expect(app.texts().join("\n")).toContain("我来亲自接手 · Herdr");

  await app.press("id:brief-tech-toggle");
  await app.waitUntil(() => !app.shows("id:brief-tech-body"), { timeout: 10000 });
  await app.press("id:brief-tech-toggle");
  await app.waitUntil(() => app.shows("id:brief-tech-body"), { timeout: 10000 });

  await app.press("id:harness-toggle-detail");
  await app.press("id:brief-tech-toggle");
  await app.waitUntil(() => !app.shows("id:brief-tech-body"), { timeout: 10000 });

  await app.press("id:harness-toggle-takeover");
  await app.waitUntil(() => app.shows("id:taking-over-banner"), { timeout: 10000 });
  expect(app.texts()).toContain("你正在亲自处理，自动推进已暂停");
  expect(app.texts()).toContain("交还给团队");
  await app.press("id:taking-over-hand-back");
  await app.waitUntil(() => app.texts().includes("event:handback:mstar-factory:t3a1"), {
    timeout: 10000,
  });
  await app.press("id:harness-toggle-takeover");
  await app.waitUntil(() => !app.shows("id:taking-over-banner"), { timeout: 10000 });
  await app.press("id:brief-takeover-herdr");
  await app.waitUntil(() => app.texts().includes("event:herdr:hc://local/mstar-factory/t3a1"), {
    timeout: 10000,
  });
});

test("disables online preview button with honest note when hasMStarView is false", async () => {
  const app = await ready();
  expect(app.enabled("id:brief-open-mstar-view")).toBe(true);
  expect(app.shows("id:brief-mstar-unavailable")).toBe(false);

  await app.press("id:harness-toggle-mstar");
  await app.waitUntil(() => !app.enabled("id:brief-open-mstar-view"), { timeout: 10000 });
  expect(app.shows("id:brief-mstar-unavailable")).toBe(true);
  expect(app.texts()).toContain("当前节点暂无在线预览，暂时无法打开。");
  await app.press("id:brief-open-mstar-view").catch(() => {});
  expect(app.texts().some((t) => t.includes("event:mstar-view"))).toBe(false);

  await app.press("id:harness-toggle-mstar");
  await app.waitUntil(() => app.enabled("id:brief-open-mstar-view"), { timeout: 10000 });
  expect(app.shows("id:brief-mstar-unavailable")).toBe(false);
});

test("mind adopt preview lists records read-only and adopts only on explicit click", async () => {
  const app = await ready();
  await app.press("id:brief-jump-mind");
  await app.waitUntil(() => app.shows("id:mind-adopt-section"), { timeout: 10000 });
  expect(app.texts()).toContain("同步用到其他项目");
  expect(app.shows("id:mind-adopt-preview-list")).toBe(false);

  await app.press("id:mind-adopt-source-factory-source-b");
  await app.waitUntil(() => app.shows("id:mind-adopt-preview-list"), { timeout: 10000 });
  expect(app.texts()).toContain("event:adopt-preview:factory-source-b");
  expect(app.texts()).toContain("提交前先跑类型检查");
  expect(app.texts()).toContain("发布前核对变更日志");
  expect(app.texts().some((t) => t.includes("event:adopt-record") || t.includes("event:adopt-entry"))).toBe(false);

  await app.press("id:mind-adopt-item-rec-1");
  await app.waitUntil(() => app.texts().includes("event:adopt-record:rec-1"), { timeout: 10000 });
  await app.press("id:mind-adopt-item-ent-2");
  await app.waitUntil(() => app.texts().includes("event:adopt-entry:ent-2"), { timeout: 10000 });
});

test("expanding technical details reveals L2 technical fields, single terminal tail, hc address, files, snippet, and diff", async () => {
  const app = await ready();
  expect(app.shows("id:brief-tech-body")).toBe(false);

  await app.press("id:brief-tech-toggle");
  await app.waitUntil(() => app.shows("id:brief-tech-body"), { timeout: 10000 });

  const joined = app.texts("id:node-inspector-drawer").join("\n");
  for (const label of ["mstar.alias", "驱动引擎", "执行设备", "MCP", "工具调用", "用量", "最近工具调用"]) {
    expect(joined).toContain(label);
  }
  expect(app.shows("id:usage-view-section")).toBe(true);
  expect(app.shows("id:tool-call-update-section")).toBe(true);
  expect(app.shows("id:external-terminal-tail-section")).toBe(true);
  expect((joined.match(/终端尾行/g) ?? []).length).toBe(1);
  expect(joined).toContain("hc://local/mstar-factory/t3a1");
  expect(joined).toContain("packages/hub/src/inbox-store.ts");
  expect(joined).toContain("write tmp -> rename inbox-004.json (atomic)");
  expect(joined).toContain("?? packages/hub/src/inbox-store.test.ts");

  await app.press("id:harness-switch-blocked");
  await app.waitUntil(() => app.texts().includes("当前阻塞"), { timeout: 10000 });
  expect(app.texts()).toContain("■ 卡住了");
  expect(app.shows("id:brief-inline-l2")).toBe(false);
  expect(app.shows("id:brief-tech-body")).toBe(false);
});

test("mind mode uses boss preference copy by default and expert Mindcore fields in detailMode", async () => {
  const app = await ready();
  await app.press("id:brief-jump-mind");
  await app.waitUntil(() => app.shows("id:mind-candidates"), { timeout: 10000 });
  expect(app.shows("id:inspector-scroll-mind")).toBe(true);

  const bossMind = app.texts().join("\n");
  expect(bossMind).toContain("项目偏好与经验");
  expect(bossMind).toContain("已记住的偏好与判断（2 条）");
  expect(bossMind).toContain("记住这条");
  expect(bossMind).toContain("暂不记录");
  expect(bossMind).not.toContain("mindcore-nshm");
  expect(bossMind).not.toContain("Mindcore");

  await app.press("id:harness-toggle-detail");
  await app.waitUntil(() => app.texts().join("\n").includes("mindcore-nshm"), { timeout: 10000 });
  const joined = app.texts().join("\n");
  expect(joined).toContain("Mindcore · factory:mstar-factory");
  expect(joined).toContain("Mindcore 0.7.0 · rev 4 · 2 条 capture 待归并");
  expect(joined).toContain("零 Unix Socket · 零 daemon");
  expect(joined).toContain("recall");
  expect(joined).toContain("knowledge_write");
  expect(joined).toContain("判断 #1：hub_inbox 采用 tmp + rename 原子写入保证幂等。");
  expect(app.shows("id:cand-row-cand-1")).toBe(true);
  expect(app.shows("id:cand-promote-cand-3")).toBe(false);
  expectCleanCopy(app.texts());

  await app.press("id:cand-drop-cand-2");
  await app.waitUntil(() => app.texts().includes("event:review:mstar-factory:cand-2:drop"), {
    timeout: 10000,
  });
  expect(app.texts()).toContain("已 drop");

  await app.press("id:cand-promote-cand-1");
  await app.waitUntil(() => app.texts().includes("event:review:mstar-factory:cand-1:promote"), {
    timeout: 10000,
  });
  expect(app.enabled("id:mind-absorb-all")).toBe(false);
  expect(app.texts().join("\n")).toContain("rev 5 · 0 条 capture 待归并");
});

test("0.5.0 brief shows currentStep, steer send/failure notices and Layer 1 rate-limit recovery", async () => {
  const app = await ready();
  expect(app.shows("id:steer-section")).toBe(true);
  expect(app.texts()).toContain("正在补齐幂等重放单测");

  await app.paste("id:steer-input", { text: "先补深色对比" });
  expect(app.enabled("id:steer-send")).toBe(true);
  await app.press("id:steer-send");
  await app.waitUntil(() => app.texts().includes("已发送补充指示"), { timeout: 10000 });
  expect(app.value("id:steer-input")).toBe("");
  expect(app.texts("id:probe-steer-target").join("")).toBe("hc://local/mstar-factory/t3a1");

  await app.press("id:harness-actor-empty-address");
  await app.paste("id:steer-input", { text: "空地址回退" });
  await app.press("id:steer-send");
  await app.waitUntil(() => app.value("id:steer-input") === "", { timeout: 10000 });
  expect(app.texts("id:probe-steer-target").join("")).toBe("hc://local/mstar-factory/t3a1");

  await app.press("id:harness-toggle-steer-fail");
  await app.paste("id:steer-input", { text: "再试一次" });
  await app.press("id:steer-send");
  await app.waitUntil(() => app.texts("id:steer-notice").join(" ").includes("补充指示发送失败，请稍后重试。"), { timeout: 10000 });
  expect(app.texts("id:steer-notice").join(" ")).not.toContain("TIMEOUT");
  expect(app.value("id:steer-input")).toBe("再试一次");
  await app.press("id:harness-toggle-detail");
  await app.press("id:steer-send");
  await app.waitUntil(() => app.texts("id:steer-notice").join(" ").includes("补充指示发送失败（TIMEOUT），请稍后重试。"), { timeout: 5000 });
  expect(app.texts("id:steer-notice").join(" ")).toContain("TIMEOUT");
  await app.press("id:harness-toggle-detail");
  await app.press("id:harness-toggle-steer-fail");

  await app.press("id:harness-inject-refusal");
  await app.waitUntil(() => app.shows("id:refusal-banner"), { timeout: 10000 });
  expect(app.texts()).toContain("服务繁忙，进度已保留。");
  expect(app.shows("id:refusal-code")).toBe(false);

  await app.press("id:refusal-retry");
  await app.waitUntil(() => !app.shows("id:refusal-banner"), { timeout: 10000 });
  expect(app.texts().some((item) => item.includes("event:refusal-retry"))).toBe(true);

  await app.press("id:harness-inject-refusal");
  await app.press("id:harness-toggle-detail");
  await app.waitUntil(() => app.shows("id:refusal-code"), { timeout: 10000 });
  expect(app.texts("id:refusal-code")).toContain("RATE_LIMITED");
  expect(app.texts("id:refusal-banner").join("\n")).toContain("可安全重试");
});

test("refusal banner maps codes to truthful Layer 1 copy and honors retryable and handler availability", async () => {
  const app = await ready();

  await app.press("id:harness-inject-refusal-quota");
  await app.waitUntil(() => app.texts("id:refusal-summary").join("").includes("额度已用完，进度已保留。"), { timeout: 10000 });
  expect(app.texts("id:refusal-banner").join("\n")).not.toContain("服务繁忙，进度已保留。");
  expect(app.shows("id:refusal-retry")).toBe(true);

  await app.press("id:harness-inject-refusal-model");
  await app.waitUntil(() => app.texts("id:refusal-summary").join("").includes("当前模型不可用，请切换模型后重试。"), { timeout: 10000 });
  expect(app.shows("id:refusal-retry")).toBe(false);
  expect(app.texts("id:refusal-guidance").join("")).toContain("请调整后重新发送。");
  await app.press("id:refusal-dismiss");
  await app.waitUntil(() => !app.shows("id:refusal-banner"), { timeout: 10000 });

  await app.press("id:harness-inject-refusal-overflow");
  await app.waitUntil(() => app.texts("id:refusal-summary").join("").includes("上下文已满，请精简后继续。"), { timeout: 10000 });
  expect(app.shows("id:refusal-retry")).toBe(true);

  await app.press("id:harness-inject-refusal-other");
  await app.waitUntil(() => app.texts("id:refusal-summary").join("").includes("本次请求未完成，进度已保留。"), { timeout: 10000 });

  await app.press("id:harness-toggle-refusal-handler");
  await app.press("id:harness-inject-refusal-quota");
  await app.waitUntil(() => app.texts("id:refusal-guidance").join("").includes("请重新发送上一条消息。"), { timeout: 10000 });
  expect(app.shows("id:refusal-retry")).toBe(false);
  expectCleanCopy(app.texts());
});

test("refusal banner hides retry when retry availability reports no remembered prompt", async () => {
  const app = await ready();
  await app.press("id:harness-toggle-refusal-availability");
  await app.press("id:harness-inject-refusal");
  await app.waitUntil(() => app.shows("id:refusal-banner"), { timeout: 10000 });
  expect(app.shows("id:refusal-retry")).toBe(false);
  expect(app.texts("id:refusal-guidance").join("")).toContain("请重新发送上一条消息。");
  expectCleanCopy(app.texts());
});

test("refusal retry clears the notice only after an admitted retry", async () => {
  const app = await ready();
  await app.press("id:harness-inject-refusal-overflow");
  await app.waitUntil(() => app.shows("id:refusal-retry"), { timeout: 10000 });

  await app.press("id:harness-toggle-refusal-fail");
  await app.press("id:refusal-retry");
  await app.waitUntil(() => app.shows("id:refusal-retry-error"), { timeout: 10000 });
  expect(app.shows("id:refusal-banner")).toBe(true);
  expect(app.texts("id:probe-refusal-state").join("")).toContain("cleared:0 live:1");
  expect(app.texts("id:refusal-retry-error").join("")).toContain("请重新发送上一条消息。");

  await app.press("id:harness-toggle-refusal-fail");
  await app.press("id:refusal-retry");
  await app.waitUntil(() => !app.shows("id:refusal-banner"), { timeout: 10000 });
  expect(app.texts("id:probe-refusal-state").join("")).toContain("cleared:1 live:0");
  expect(app.texts()).toContain("event:refusal-retry");
  expectCleanCopy(app.texts());
});

test("detailMode renders tool_call_update diff and honest UsageView with copyable resumeToken", async () => {
  const app = await ready();
  expect(app.shows("id:tool-call-update-section")).toBe(false);
  expect(app.shows("id:usage-view-section")).toBe(false);

  await app.press("id:harness-toggle-detail");
  await app.waitUntil(() => app.shows("id:usage-view-section"), { timeout: 10000 });
  expect(app.shows("id:tool-call-update-section")).toBe(true);
  expect(app.shows("id:tool-call-diff-tc-1")).toBe(false);

  await app.press("id:tool-call-toggle-tc-1");
  await app.waitUntil(() => app.shows("id:tool-call-diff-tc-1"), { timeout: 10000 });
  const texts = app.texts();
  expect(texts).toContain("Edit");
  expect(texts).toContain("completed");
  expect(texts).toContain("exit 0");
  expect(texts).toContain("- const old = 0;");
  expect(texts).toContain("+ const next = 1;");

  expect(app.texts("id:usage-context-pct")).toEqual(["32%"]);
  expect(app.shows("id:usage-context-bar")).toBe(true);
  expect(texts).toContain("$0.42");
  expect(texts).toContain("inputTokens");
  expect(texts).toContain("cacheWriteTokens");
  expect(texts).toContain("reasoningTokens");
  expect(texts).toContain("hc://local/mstar-factory/t3a1");
  expect(texts).toContain("feat/inbox-atomic");

  await app.press("id:resume-token-copy");
  await app.waitUntil(() => { const label = app.texts("id:resume-token-copy").join(" "); return label.includes("已复制") || label.includes("已请求复制，请确认"); }, { timeout: 10000 });
});

test("missing usage values and resumeToken render — without fabricating numbers", async () => {
  const app = await ready();
  await app.press("id:harness-null-usage");
  await app.press("id:harness-toggle-detail");
  await app.waitUntil(() => app.shows("id:usage-view-section"), { timeout: 10000 });
  expect(app.texts("id:usage-context-pct")).toEqual(["—"]);
  expect(app.shows("id:usage-context-bar")).toBe(false);
  expect(app.shows("id:resume-token-empty")).toBe(true);
  expect(app.shows("id:resume-token-copy")).toBe(false);
  expect(app.texts().filter((item) => item === "—").length).toBeGreaterThanOrEqual(7);
});

test("mind-only mode hides mode tabs and absorbAll invokes callback with factoryId", async () => {
  const app = await ready();
  await app.press("id:harness-mind-only");
  await app.waitUntil(() => app.shows("id:mind-candidates"), { timeout: 10000 });
  expect(app.shows("id:inspector-tab-brief")).toBe(false);
  expect(app.shows("id:inspector-tab-mind")).toBe(false);

  expect(app.enabled("id:mind-absorb-all")).toBe(true);
  expect(app.texts()).toContain("全部记住（2）");
  await app.press("id:mind-absorb-all");
  await app.waitUntil(() => app.texts().includes("event:absorb:mstar-factory"), {
    timeout: 10000,
  });
  expect(app.enabled("id:mind-absorb-all")).toBe(false);
  expect(app.texts().join("\n")).toContain("0 条新经验等你点头");

  await app.press("id:harness-toggle-detail");
  await app.waitUntil(() => app.texts().join("\n").includes("rev 6"), { timeout: 10000 });
  expectCleanCopy(app.texts());
});

test("three tabs switch between brief, collaboration flow and preferences with onChangeTab", async () => {
  const app = await ready();
  expect(app.shows("id:inspector-tab-brief")).toBe(true);
  expect(app.shows("id:inspector-tab-collab")).toBe(true);
  expect(app.shows("id:inspector-tab-mind")).toBe(true);
  expect(app.texts("id:inspector-tab-collab")).toContain("协作往来 (5)");
  expect(app.shows("id:inspector-scroll-brief")).toBe(true);

  await app.press("id:inspector-tab-collab");
  await app.waitUntil(() => app.shows("id:inspector-collab-scroll"), { timeout: 10000 });
  expect(app.shows("id:inspector-scroll-brief")).toBe(false);
  expect(app.texts("id:probe-tab-event")).toEqual(["tab:collab"]);
  expect(app.accessibility("id:inspector-tab-collab")).toMatchObject({ selected: true });

  await app.press("id:inspector-tab-mind");
  await app.waitUntil(() => app.shows("id:mind-candidates"), { timeout: 10000 });
  expect(app.shows("id:inspector-scroll-mind")).toBe(true);
  expect(app.shows("id:inspector-collab-scroll")).toBe(false);
  expect(app.shows("id:collab-follow")).toBe(false);
  expect(app.texts()).toContain("项目偏好与经验");
  expect(app.texts()).toContain("已记住的偏好与判断（2 条）");
  expect(app.texts("id:probe-tab-event")).toEqual(["tab:mind"]);

  await app.press("id:inspector-tab-mind");
  await app.waitUntil(() => app.shows("id:mind-candidates"), { timeout: 10000 });
  await app.press("id:inspector-tab-brief");
  await app.waitUntil(() => app.shows("id:inspector-scroll-brief"), { timeout: 10000 });
  expect(app.shows("id:brief-identity")).toBe(true);
  await openTechDetails(app);
  expect(app.shows("id:actor-identity-section")).toBe(true);
  expect(app.texts("id:probe-tab-event")).toEqual(["tab:brief"]);
});

test("collaboration flow lists newest-first with aliases, time, badges, category filters and expandable <hc> bodies", async () => {
  const app = await ready();
  await app.press("id:inspector-tab-collab");
  await app.waitUntil(() => app.shows("id:inspector-collab-scroll"), { timeout: 10000 });

  const listTexts = app.texts();
  const order = [
    "派发冒烟构建任务",
    "核验结论：快照体积达标",
    "请确认缓存键格式",
    "同步云端构建进度",
    "备忘发版窗口",
  ].map((summary) => listTexts.indexOf(summary));
  for (const idx of order) expect(idx).toBeGreaterThanOrEqual(0);
  for (let i = 1; i < order.length; i += 1) expect(order[i]!).toBeGreaterThan(order[i - 1]!);
  expect(listTexts).not.toContain("第三方无关汇报");
  for (const text of ["@factory-lead → @mini-lead", "@mini-lead → @factory-lead", "任务", "结论", "核验", "同步"]) {
    expect(listTexts).toContain(text);
  }
  expect(app.texts("id:exchange-time-ex-1")[0]).toMatch(/^\d{2}:\d{2}$/);

  await app.press("id:collab-filter-task");
  let filtered = app.texts();
  expect(filtered).toContain("派发冒烟构建任务");
  expect(filtered).not.toContain("核验结论：快照体积达标");
  expect(filtered).not.toContain("同步云端构建进度");

  await app.press("id:collab-filter-verify");
  filtered = app.texts();
  expect(filtered).toContain("请确认缓存键格式");
  expect(filtered).not.toContain("派发冒烟构建任务");

  await app.press("id:collab-filter-conclusion");
  filtered = app.texts();
  expect(filtered).toContain("核验结论：快照体积达标");
  expect(filtered).not.toContain("请确认缓存键格式");

  await app.press("id:collab-filter-sync");
  filtered = app.texts();
  expect(filtered).toContain("同步云端构建进度");
  expect(filtered).toContain("备忘发版窗口");
  expect(filtered).not.toContain("派发冒烟构建任务");

  await app.press("id:collab-filter-all");
  expect(app.shows("id:exchange-body-ex-1")).toBe(false);
  expect(app.texts("id:exchange-toggle-ex-1")).toContain("展开 <hc> 原文");
  await app.press("id:exchange-toggle-ex-1");
  await app.waitUntil(() => app.shows("id:exchange-body-ex-1"), { timeout: 10000 });
  expect(app.texts("id:exchange-body-ex-1").join("")).toBe(
    "<hc from=\"factory-lead\">task: 执行 build-farm 冒烟构建并回传结果。</hc>",
  );
  expect(app.texts("id:exchange-toggle-ex-1")).toContain("收起原文");

  await app.press("id:exchange-toggle-ex-2");
  await app.waitUntil(() => app.shows("id:exchange-body-ex-2"), { timeout: 10000 });
  expect(app.texts("id:exchange-body-ex-2").join("")).toBe(
    '<hc from="mini-lead">verdict: PASS 快照余量充足</hc>',
  );
  await app.press("id:exchange-toggle-ex-1");
  await app.waitUntil(() => !app.shows("id:exchange-body-ex-1"), { timeout: 10000 });
  expectCleanCopy(app.texts());
});

test("external open to node/pair collaboration tab and @对方 跟进 fills assistant composer", async () => {
  const app = await ready();
  await app.press("id:harness-open-node-collab");
  await app.waitUntil(() => app.shows("id:inspector-collab-scroll"), { timeout: 10000 });
  expect(app.texts("id:collab-follow")).toContain("@mini-lead 跟进");
  expect(app.enabled("id:collab-follow")).toBe(true);

  await app.press("id:collab-follow");
  await app.waitUntil(() => app.value("id:probe-composer") === "@mini-lead ", { timeout: 10000 });
  expect(app.texts("id:probe-event").join("")).toContain("event:mention:mini-lead");

  await app.press("id:harness-open-pair-collab");
  await app.waitUntil(() => app.texts("id:inspector-title").join("") === "@factory-lead ⇄ @mini-lead", { timeout: 10000 });
  expect(app.texts("id:inspector-tab-collab")).toContain("协作往来 (4)");
  const pairList = app.texts();
  expect(pairList).toContain("派发冒烟构建任务");
  expect(pairList).not.toContain("同步云端构建进度");
  expect(pairList).not.toContain("第三方无关汇报");

  expect(app.shows("id:collab-open-peer")).toBe(true);
  await app.press("id:collab-open-peer");
  await app.waitUntil(() => app.texts("id:probe-event").join("").includes("event:subcanvas:mini-1"), { timeout: 10000 });
});

test("collaboration tab falls back to hub listActorExchanges when exchanges prop is omitted", async () => {
  const app = await ready();
  await app.press("id:harness-toggle-prop-ex");
  await app.press("id:inspector-tab-collab");
  await app.waitUntil(
    () => app.texts().includes("派发冒烟构建任务"),
    { timeout: 10000 },
  );
  expect(app.texts("id:inspector-tab-collab")).toContain("协作往来 (5)");
});

test("drawer fetches full pair history beyond preview slice via listActorExchanges filter", async () => {
  const app = await ready();
  await app.press("id:harness-open-old-pair");
  await app.waitUntil(
    () => app.texts("id:inspector-tab-collab").join("") === "协作往来 (4)",
    { timeout: 10000 },
  );
  expect(app.texts("id:inspector-subtitle").join("")).toContain("4 条往来");
  expect(app.texts("id:probe-list-filter").join("")).toContain("actor=old-a;limit=500");
  const listText = app.texts("id:exchange-list").join("\n");
  for (const n of [1, 2, 3, 4]) expect(listText).toContain(`旧区间派发任务 ${n}`);
  expect(listText).not.toContain("近期无关往来");
  expect(app.texts("id:inspector-title").join("")).toBe("@old-alpha → @old-beta");
  expect(app.shows("id:exchange-empty")).toBe(false);
});

test("empty pair history resolves aliases from actor identity and pair.bidirectional direction", async () => {
  const app = await ready();
  await app.press("id:harness-open-empty-oneway");
  await app.waitUntil(() => app.shows("id:exchange-empty"), { timeout: 10000 });
  expect(app.texts("id:inspector-title").join("")).toBe("@remote-ops → @factory-lead");
  expect(app.texts("id:inspector-title").join("")).not.toContain("mstar-factory:t3a1");

  await app.press("id:harness-open-empty-bidi");
  await app.waitUntil(
    () =>
      app.texts("id:inspector-title").join("") === "@factory-lead ⇄ @remote-ops" &&
      app.shows("id:exchange-empty"),
    { timeout: 10000 },
  );
  expect(app.texts("id:inspector-tab-collab")).toContain("协作往来 (0)");
});

test("Level 1 context follow and jump peer relative to sub-canvas owner for both ID orderings", async () => {
  const app = await ready();
  await app.press("id:harness-sub-peer-a");
  await app.waitUntil(() => app.texts("id:collab-follow").join("") === "@peer-a 跟进", { timeout: 10000 });
  expect(app.texts("id:collab-open-peer").join("")).toBe("进入 @peer-a ↗");
  expect(app.texts().join("\n")).not.toContain("@owner-b 跟进");
  await app.press("id:collab-open-peer");
  await app.waitUntil(() => app.texts("id:probe-event").join("").includes("event:subcanvas:a-peer"), { timeout: 10000 });

  await app.press("id:harness-sub-peer-z");
  await app.waitUntil(() => app.texts("id:collab-follow").join("") === "@peer-z 跟进", { timeout: 10000 });
  expect(app.texts("id:collab-open-peer").join("")).toBe("进入 @peer-z ↗");
  expect(app.texts().join("\n")).not.toContain("@owner-a 跟进");
  await app.press("id:collab-open-peer");
  await app.waitUntil(() => app.texts("id:probe-event").join("").includes("event:subcanvas:z-peer"), { timeout: 10000 });

  await app.press("id:harness-sub-child");
  await app.waitUntil(() => app.texts("id:collab-follow").join("") === "@child-b 跟进", { timeout: 10000 });
  expect(app.shows("id:collab-open-peer")).toBe(false);
  expect(app.texts().join("\n")).toContain("不跳离画布直接跟进");
});

test("brief inline edits @alias and duty with validation and saves via callback or hub extension", async () => {
  const app = await ready();
  await openTechDetails(app);
  expect(app.value("id:identity-alias-input")).toBe("factory-lead");
  expect(app.value("id:identity-duty-input")).toBe("统筹 inbox 原子写入与协作");

  await app.clear("id:identity-alias-input");
  await app.paste("id:identity-alias-input", { text: "x" });
  await app.press("id:identity-save");
  await app.waitUntil(() => app.shows("id:identity-alias-error"), { timeout: 10000 });
  expect(app.texts("id:identity-alias-error").join("")).toContain("2–24 位字母");
  expect(app.texts("id:probe-event").join("")).not.toContain("event:identity:");

  await app.clear("id:identity-alias-input");
  await app.paste("id:identity-alias-input", { text: "@new-lead" });
  await app.clear("id:identity-duty-input");
  await app.paste("id:identity-duty-input", { text: "负责跨机协作与核验" });
  await app.press("id:identity-save");
  await app.waitUntil(
    () => app.texts("id:probe-event").join("").includes("event:identity:new-lead:负责跨机协作与核验"),
    { timeout: 10000 },
  );
  expect(app.value("id:identity-alias-input")).toBe("new-lead");
  expect(app.shows("id:identity-alias-error")).toBe(false);
  expect(app.texts("id:identity-save-notice").join("")).toContain("已保存身份与职责");
  expect(app.texts("id:hc-label-sync-section").join("\n")).toContain('mstar.alias="new-lead"');

  await app.press("id:harness-toggle-identity-cb");
  await app.clear("id:identity-alias-input");
  await app.paste("id:identity-alias-input", { text: "hub-lead" });
  await app.clear("id:identity-duty-input");
  await app.paste("id:identity-duty-input", { text: "由 Hub 扩展保存职责" });
  await app.press("id:identity-save");
  await app.waitUntil(
    () => app.texts("id:probe-event").join("").includes("event:hub-upsert:hub-lead"),
    { timeout: 10000 },
  );
  expect(app.value("id:identity-alias-input")).toBe("hub-lead");
  expect(app.value("id:identity-duty-input")).toBe("由 Hub 扩展保存职责");
  expectCleanCopy(app.texts());
});

test("readonly_external claim-and-allow-dispatch works via callback and hub extension", async () => {
  const app = await ready();
  await openTechDetails(app);
  expect(app.shows("id:adopt-external-btn")).toBe(false);

  await app.press("id:harness-actor-readonly");
  await app.waitUntil(() => app.shows("id:adopt-external-btn"), { timeout: 10000 });
  expect(app.texts("id:adopt-external-section").join("\n")).toContain("默认只读 · 尚未认领");
  expect(app.texts("id:adopt-external-btn")).toContain("认领并允许派活");

  await app.press("id:adopt-external-btn");
  await app.waitUntil(
    () => app.texts("id:probe-event").join("").includes("event:adopt:mstar-factory:t3a1:ext-runner"),
    { timeout: 10000 },
  );
  await app.waitUntil(() => !app.shows("id:adopt-external-btn"), { timeout: 10000 });
  expect(app.texts("id:identity-save-notice").join("")).toContain("已认领 @ext-runner，允许派活。");

  await app.press("id:harness-actor-readonly");
  await app.waitUntil(() => app.shows("id:adopt-external-btn"), { timeout: 10000 });
  await app.press("id:harness-toggle-identity-cb");
  await app.press("id:adopt-external-btn");
  await app.waitUntil(
    () => app.texts("id:probe-event").join("").includes("event:hub-adopt:ext-runner"),
    { timeout: 10000 },
  );
  await app.waitUntil(() => !app.shows("id:adopt-external-btn"), { timeout: 10000 });
  expectCleanCopy(app.texts());
});

test("TAKING_OVER notice from actor state hands back, and default hc label sync status toggles", async () => {
  const app = await ready();
  expect(app.shows("id:taking-over-banner")).toBe(false);
  await openTechDetails(app);
  await app.press("id:harness-actor-state-takeover");
  await app.waitUntil(() => app.shows("id:taking-over-banner"), { timeout: 10000 });
  const bannerL1 = app.texts("id:taking-over-banner").join("\n");
  expect(bannerL1).toContain("自动派活已暂缓，不会写入内容。");
  expect(bannerL1).not.toContain("TAKING_OVER");
  await app.press("id:harness-toggle-detail");
  await app.waitUntil(() => app.texts("id:taking-over-banner").join("\n").includes("TAKING_OVER"), { timeout: 5000 });
  expect(app.texts("id:taking-over-banner").join("\n")).toContain("处于 TAKING_OVER 状态，自动派活已暂缓，写入 0 次。");
  await app.press("id:harness-toggle-detail");
  expect(app.texts("id:taking-over-hand-back")).toContain("交还给团队");

  await app.press("id:taking-over-hand-back");
  await app.waitUntil(
    () => app.texts().includes("event:handback:mstar-factory:t3a1"),
    { timeout: 10000 },
  );

  expect(app.texts("id:hc-label-sync-status")).toEqual(["开启"]);
  expect(app.texts("id:hc-label-sync-section").join("\n")).toContain("默认同步至 hc label");
  await app.press("id:hc-label-sync-toggle");
  await app.waitUntil(() => app.texts("id:hc-label-sync-status")[0] === "关闭", { timeout: 10000 });
  await app.press("id:hc-label-sync-toggle");
  await app.waitUntil(() => app.texts("id:hc-label-sync-status")[0] === "开启", { timeout: 10000 });

  await app.press("id:hc-label-open-settings");
  await app.waitUntil(() => app.texts("id:probe-event").join("").includes("event:open-settings"), { timeout: 10000 });
  await app.press("id:brief-open-subcanvas");
  await app.waitUntil(() => app.texts("id:probe-event").join("").includes("event:subcanvas:mstar-factory:t3a1"), { timeout: 10000 });
  expectCleanCopy(app.texts());
});

test("assistantName drives chief_route label and external claim hint while default stays 小星", async () => {
  const app = await ready();
  await app.press("id:harness-open-node-collab");
  await app.waitUntil(() => app.shows("id:inspector-collab-scroll"), { timeout: 10000 });
  expect(app.texts().join("\n")).toContain("小星派活");

  await app.press("id:harness-actor-readonly");
  await app.waitUntil(() => app.shows("id:adopt-external-btn"), { timeout: 10000 });
  expect(app.texts("id:adopt-external-section").join("\n")).toContain("认领后允许小星直接向 @ext-runner 派活。");

  await app.press("id:harness-open-node-collab");
  await app.waitUntil(() => app.shows("id:inspector-collab-scroll"), { timeout: 10000 });
  await app.press("id:harness-assistant-xingzai");
  await app.waitUntil(() => app.texts().join("\n").includes("星仔派活"), { timeout: 5000 });
  const collabCopy = app.texts().join("\n");
  expect(collabCopy).toContain("星仔派活");
  expect(collabCopy).not.toContain("小星派活");

  await app.press("id:harness-actor-readonly");
  await app.waitUntil(() => app.shows("id:adopt-external-btn"), { timeout: 10000 });
  const claimCopy = app.texts("id:adopt-external-section").join("\n");
  expect(claimCopy).toContain("认领后允许星仔直接向 @ext-runner 派活。");
  expect(claimCopy).not.toContain("小星");
});

test("identity and adopt failures hide raw codes in L1 and keep them in L2", async () => {
  const app = await ready();
  await openTechDetails(app);
  await app.press("id:harness-toggle-identity-cb");
  await app.press("id:harness-toggle-identity-fail");
  await app.clear("id:identity-alias-input");
  await app.paste("id:identity-alias-input", { text: "fail-lead" });
  await app.press("id:identity-save");
  await app.waitUntil(() => app.texts("id:identity-save-notice").join("").includes("身份保存失败"), { timeout: 10000 });
  expect(app.texts("id:identity-save-notice").join("")).toBe("身份保存失败，请稍后重试。");
  await app.press("id:harness-toggle-detail");
  await app.press("id:identity-save");
  await app.waitUntil(() => app.texts("id:identity-save-notice").join("").includes("IO_FAILED"), { timeout: 5000 });
  expect(app.texts("id:identity-save-notice").join("")).toBe("身份保存失败（IO_FAILED），请稍后重试。");
  await app.press("id:harness-toggle-detail");
  await app.press("id:harness-toggle-identity-fail");

  await app.press("id:harness-actor-readonly");
  await app.waitUntil(() => app.shows("id:adopt-external-btn"), { timeout: 10000 });
  await openTechDetails(app);
  await app.press("id:harness-toggle-adopt-fail");
  await app.press("id:adopt-external-btn");
  await app.waitUntil(() => app.texts("id:identity-save-notice").join("").includes("认领未完成"), { timeout: 10000 });
  expect(app.texts("id:identity-save-notice").join("")).toBe("认领未完成，请稍后重试。");
  await app.press("id:harness-toggle-detail");
  await app.press("id:adopt-external-btn");
  await app.waitUntil(() => app.texts("id:identity-save-notice").join("").includes("WORKER_NOT_FOUND"), { timeout: 5000 });
  expect(app.texts("id:identity-save-notice").join("")).toBe("认领未完成（WORKER_NOT_FOUND），请稍后重试。");
  await app.press("id:harness-toggle-detail");
  await app.press("id:harness-toggle-adopt-fail");
});

test("controlled hc label sync prefers host prop over local shadow and reports toggles", async () => {
  const app = await ready();
  await openTechDetails(app);
  expect(app.texts("id:hc-label-sync-status")).toEqual(["开启"]);
  await app.press("id:harness-controlled-hc");
  await app.press("id:hc-label-sync-toggle");
  await app.waitUntil(() => app.texts("id:hc-label-sync-status")[0] === "关闭", { timeout: 10000 });
  expect(app.texts("id:probe-event").join("")).toContain("event:hc-change:false");

  await app.press("id:harness-external-hc");
  await app.waitUntil(() => app.texts("id:hc-label-sync-status")[0] === "开启", { timeout: 10000 });

  await app.press("id:hc-label-sync-toggle");
  await app.waitUntil(() => app.texts("id:hc-label-sync-status")[0] === "关闭", { timeout: 10000 });
  expect(app.texts("id:probe-event").join("")).toContain("event:hc-change:false");
  expectCleanCopy(app.texts());
});

test("brief mention action requires a routable alias and never falls back to node title", async () => {
  const app = await ready();
  expect(app.shows("id:brief-footer-mention")).toBe(true);
  expect(app.texts("id:brief-footer-mention").join("")).toContain("@factory-lead 发消息");
  await app.press("id:brief-footer-mention");
  await app.waitUntil(() => app.value("id:probe-composer") === "@factory-lead ", { timeout: 10000 });
  expect(app.texts("id:probe-event").join("")).toContain("event:mention:factory-lead");

  await app.press("id:harness-actor-no-alias");
  await app.waitUntil(() => !app.shows("id:brief-footer-mention"), { timeout: 10000 });
  expect(app.texts().join("\n")).not.toContain("@p2-orche 移动端配色 发消息");
  expect(app.texts().join("\n")).not.toContain("@移动端配色核对 发消息");
  expect(app.value("id:probe-composer")).toBe("@factory-lead ");

  await app.press("id:harness-actor-no-alias");
  await app.waitUntil(() => app.shows("id:brief-footer-mention"), { timeout: 10000 });
  expect(app.texts("id:brief-footer-mention").join("")).toContain("@factory-lead 发消息");
  expectCleanCopy(app.texts());
});

test("identity and adopt request payloads send factoryId when bound and explicit empty clear when unbound", () => {
  const withProject = buildIdentityUpsertInput({
    actorId: "a-1", address: "hc://local/a-1", alias: "lead", duty: "统筹", factoryId: "f-1",
  });
  expect(withProject).toEqual({
    actorId: "a-1", address: "hc://local/a-1", alias: "lead", duty: "统筹", factoryId: "f-1",
  });
  const withoutProject = buildIdentityUpsertInput({
    actorId: "a-1", address: "hc://local/a-1", alias: "lead", duty: "统筹", factoryId: null,
  });
  expect(withoutProject).toEqual({
    actorId: "a-1", address: "hc://local/a-1", alias: "lead", duty: "统筹", factoryId: "",
  });

  expect(buildAdoptExternalInput({ address: "hc://x", alias: "ext", factoryId: "f-2" })).toEqual({
    address: "hc://x", alias: "ext", factoryId: "f-2",
  });
  const unboundAdopt = buildAdoptExternalInput({ address: "hc://x", factoryId: null });
  expect(unboundAdopt).toEqual({ address: "hc://x", factoryId: "" });
  expect(buildAdoptExternalInput({ address: "hc://x", factoryId: "  " }).factoryId).toBe("");

  const choices = drawerFactoryChoices([{ id: "f-1", name: "一号项目" }], "f-1");
  expect(choices[0]).toEqual({ id: null, label: "不归属 / 未认领只读" });
  expect(choices[1]?.id).toBe("f-1");
  expect(drawerFactoryChoices(undefined, "c-f1").map((item) => item.id)).toEqual([null, "c-f1"]);
});

test("MCP status copy reflects binary availability honestly and never invents a ready state", () => {
  const base = {
    scope: "factory" as const, factoryId: "f-1", label: "m", rev: 1, rememberedCount: 0,
    pendingCount: 0, notes: [], candidates: [], liveConnected: true,
  };
  expect(factoryMcpStatusText({ ...base, mcpBinaryAvailable: true })).toContain("可用");
  expect(factoryMcpStatusText({ ...base, mcpBinaryAvailable: false })).toContain("未就绪");
  expect(factoryMcpStatusText(base)).toBe("mstar-factory-mind MCP：状态未提供");
  expect(factoryMcpStatusText(null)).toBe("mstar-factory-mind MCP：状态未提供");
});

test("brief shows project ownership selector, shared memory and honest MCP status", async () => {
  const app = await ready();
  await openTechDetails(app);
  expect(app.shows("id:identity-factory-section")).toBe(true);
  expect(app.accessibility("id:identity-factory-mstar-factory")).toMatchObject({ selected: true });

  await app.press("id:identity-factory-none");
  expect(app.accessibility("id:identity-factory-none")).toMatchObject({ selected: true });
  await app.press("id:identity-factory-mstar-factory");
  expect(app.accessibility("id:identity-factory-mstar-factory")).toMatchObject({ selected: true });

  expect(app.texts("id:project-shared-memory").join("")).toContain("共享项目记忆：已加载 2 条偏好与判断");
  expect(app.texts("id:project-mcp-status").join("")).toBe("mstar-factory-mind MCP：状态未提供");
  expect(app.shows("id:project-mcp-hint")).toBe(false);

  await app.press("id:harness-actor-readonly");
  await app.waitUntil(() => app.shows("id:adopt-external-btn"), { timeout: 10000 });
  await app.press("id:identity-factory-none");
  expect(app.accessibility("id:identity-factory-none")).toMatchObject({ selected: true });
  await app.press("id:adopt-external-btn");
  await app.waitUntil(() => app.texts("id:identity-save-notice").join("").includes("已认领"), { timeout: 10000 });
  expectCleanCopy(app.texts());
});

test("harnessSummary, terminal tail display and PR link helpers never fabricate values", () => {
  expect(formatHarnessSummaryText(null)).toBeNull();
  expect(formatHarnessSummaryText(undefined)).toBeNull();
  expect(
    formatHarnessSummaryText({
      activeWorkflows: 3, pendingBundleCount: 2, pendingDecisionCount: 5,
      updatedAtMs: 1_700_000_000_000, source: "snapshot",
    }),
  ).toBe("活跃工作流 3 · 待审交付 2 · 待拍板 5");

  expect(terminalTailDisplayText({ address: "a", status: "ready", text: "real output line" })).toBe("real output line");
  expect(terminalTailDisplayText({ address: "a", status: "loading", text: "" })).toContain("正在读取");
  expect(terminalTailDisplayText({ address: "a", status: "empty", text: "" })).toBe("终端暂无输出。");
  expect(terminalTailDisplayText({ address: "a", status: "ready", text: "  " })).toBe("终端暂无输出。");
  expect(terminalTailDisplayText({ address: "a", status: "error", text: "" })).toContain("读取失败");
  expect(terminalTailDisplayText({ address: "a", status: "unavailable", text: "" })).toContain("未提供终端尾行读取能力");
  expect(terminalTailDisplayText(null)).toBe("暂未获取到终端尾行。");
  expect(terminalTailDisplayText(undefined, "snippet tail")).toBe("snippet tail");

  const baseActor: SceneActorIR = {
    id: "a1", address: "hc://a1", machineId: "local", kind: "external_hc", role: "external",
    title: "外部终端", statusSummary: "", state: "working", takingOver: false,
    createdMs: null, updatedMs: null, hasMStarView: false,
  };
  expect(drawerPrLinkLabel(null)).toBeNull();
  expect(drawerPrLinkLabel(baseActor)).toBeNull();
  expect(drawerPrLinkLabel({ ...baseActor, prRef: "#142" })).toBe("PR #142");
  expect(drawerPrLinkLabel({ ...baseActor, prRef: "https://github.com/o/r/pull/142" })).toBe("打开 PR 链接");
  expect(drawerPrLinkLabel({ ...baseActor, previewUrl: "http://127.0.0.1:4173/p" })).toBe("打开在线预览");
});

test("brief shows a single terminal tail inside L2 details and omits absent harnessSummary and PR link", async () => {
  const app = await ready();
  expect(app.shows("id:external-terminal-tail-section")).toBe(false);
  await openTechDetails(app);
  expect(app.count("id:external-terminal-tail-section")).toBe(1);
  expect(app.texts("id:external-terminal-tail-text").join("")).toContain("write tmp -> rename inbox-004.json (atomic)");
  expect((app.texts("id:node-inspector-drawer").join("\n").match(/终端尾行/g) ?? []).length).toBe(1);
  expect(app.shows("id:project-harness-summary")).toBe(false);
  expect(app.shows("id:brief-pr-link")).toBe(false);
  expectCleanCopy(app.texts());
});
