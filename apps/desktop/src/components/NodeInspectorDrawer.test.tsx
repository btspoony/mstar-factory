import { expect, open, test } from "nsh/test";
import { findForbiddenUiCopy } from "../console-state-v3";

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
  expect(app.shows("id:inspector-tab-brief")).toBe(true);
  expect(app.shows("id:inspector-tab-mind")).toBe(true);

  expect(app.shows("id:brief-identity")).toBe(true);
  expect(texts).toContain("● 进行中");
  expect(texts).toContain("12:34");

  expect(app.shows("id:brief-conclusion")).toBe(true);
  expect(texts).toContain("核心结论");

  expect(app.shows("id:brief-inline-l2")).toBe(true);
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

  expect(app.shows("id:brief-exits")).toBe(true);
  expect(app.shows("id:brief-open-mstar-view")).toBe(true);
  expect(app.shows("id:brief-takeover-herdr")).toBe(true);
  expect(app.shows("id:brief-jump-mind")).toBe(true);
  expect(texts).toContain("打开在线预览");
  expect(texts).toContain("我来亲自接手");
  expect(texts).toContain("查看项目记住的偏好");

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

  // Manual toggle still collapses while detailMode is on.
  await app.press("id:brief-tech-toggle");
  await app.waitUntil(() => !app.shows("id:brief-tech-body"), { timeout: 10000 });
  await app.press("id:brief-tech-toggle");
  await app.waitUntil(() => app.shows("id:brief-tech-body"), { timeout: 10000 });

  await app.press("id:harness-toggle-detail");
  // Manual open state is preserved when detailMode closes; user can still collapse manually.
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

test("expanding technical details reveals hc address, files, snippet, and diff", async () => {
  const app = await ready();
  expect(app.shows("id:brief-tech-body")).toBe(false);

  await app.press("id:brief-tech-toggle");
  await app.waitUntil(() => app.shows("id:brief-tech-body"), { timeout: 10000 });

  const joined = app.texts().join("\n");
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
  expect(joined).toContain("Mindcore 0.2.0 · rev 4 · 2 条 capture 待归并");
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
  await app.waitUntil(
    () => app.texts("id:steer-notice").join(" ").includes("补充指示发送失败（TIMEOUT）"),
    { timeout: 10000 },
  );
  expect(app.value("id:steer-input")).toBe("再试一次");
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
  await app.waitUntil(
    () => app.texts("id:refusal-summary").join("").includes("额度已用完，进度已保留。"),
    { timeout: 10000 },
  );
  expect(app.texts("id:refusal-banner").join("\n")).not.toContain("服务繁忙，进度已保留。");
  expect(app.shows("id:refusal-retry")).toBe(true);

  await app.press("id:harness-inject-refusal-model");
  await app.waitUntil(
    () => app.texts("id:refusal-summary").join("").includes("当前模型不可用，请切换模型后重试。"),
    { timeout: 10000 },
  );
  expect(app.shows("id:refusal-retry")).toBe(false);
  expect(app.texts("id:refusal-guidance").join("")).toContain("请调整后重新发送。");
  await app.press("id:refusal-dismiss");
  await app.waitUntil(() => !app.shows("id:refusal-banner"), { timeout: 10000 });

  await app.press("id:harness-inject-refusal-overflow");
  await app.waitUntil(
    () => app.texts("id:refusal-summary").join("").includes("上下文已满，请精简后继续。"),
    { timeout: 10000 },
  );
  expect(app.shows("id:refusal-retry")).toBe(true);

  await app.press("id:harness-inject-refusal-other");
  await app.waitUntil(
    () => app.texts("id:refusal-summary").join("").includes("本次请求未完成，进度已保留。"),
    { timeout: 10000 },
  );

  await app.press("id:harness-toggle-refusal-handler");
  await app.press("id:harness-inject-refusal-quota");
  await app.waitUntil(
    () => app.texts("id:refusal-guidance").join("").includes("请重新发送上一条消息。"),
    { timeout: 10000 },
  );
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
  await app.waitUntil(
    () => {
      const label = app.texts("id:resume-token-copy").join(" ");
      return label.includes("已复制") || label.includes("已请求复制，请确认");
    },
    { timeout: 10000 },
  );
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
