import { expect, test } from "nsh/test";
import {
  DEFAULT_ASSISTANT_NAME,
  HC_LABEL_SYNC_UNAVAILABLE_NOTICE,
  MAX_ASSISTANT_NAME_LENGTH,
  attentionLocateLabel,
  bossMachineLabel,
  bossRoleLabel,
  bossStatusLabel,
  exchangeCategoryLabel,
  navTabLabel,
  normalizeAssistantName,
  stripMstarIntentBlock,
} from "./console-state-copy";
import { FORBIDDEN_UI_COPY, findForbiddenUiCopy } from "./console-state-v3";

test("navTabLabel keeps module labels for all six module ids in both Layer 1 and Layer 2", () => {
  const expected: ReadonlyArray<readonly [Parameters<typeof navTabLabel>[0], string]> = [
    ["canvas", "全局画布"],
    ["repos", "项目与仓库"],
    ["memory", "记忆与经验"],
    ["team", "团队分工"],
    ["list", "清单视图"],
    ["settings", "偏好设置"],
  ];
  for (const [id, label] of expected) {
    expect(navTabLabel(id, false)).toBe(label);
    expect(navTabLabel(id, true)).toBe(label);
  }
});

test("assistant persona defaults live on one zero-dependency copy source", () => {
  expect(DEFAULT_ASSISTANT_NAME).toBe("小星");
  expect(MAX_ASSISTANT_NAME_LENGTH).toBe(12);
  expect(normalizeAssistantName("   ")).toBeNull();
  expect(normalizeAssistantName("  星仔  ")).toBe("星仔");
  expect(normalizeAssistantName("一二三四五六七八九十甲乙丙丁")).toBe("一二三四五六七八九十甲乙");
});

test("bossRoleLabel maps canonical project roles and keeps unknown roles verbatim", () => {
  for (const [role, detailMode, label] of [
    ["foreman", false, "工头"],
    ["orche", false, "工头"],
    ["pm", false, "项目经理"],
    ["mgr", false, "验证管家"],
    ["drt", false, "执行席位"],
    ["外部协作", false, "外部协作"],
    ["custom-lead", true, "custom-lead"],
    ["pm", true, "项目经理"],
  ] as const) {
    expect(bossRoleLabel(role, detailMode)).toBe(label);
  }
  for (const [role, label] of [
    ["foreman", "工头"],
    ["orche", "工头"],
    ["pm", "项目经理"],
    ["mgr", "验证管家"],
    ["drt", "执行席位"],
  ] as const) {
    expect(bossRoleLabel(role, true)).toBe(label);
  }
});

test("bossMachineLabel hides raw machine identifiers except in detailMode", () => {
  for (const [raw, label] of [
    ["local", "本机电脑"],
    ["local-mini", "工作室 Mini"],
    ["local-mini · 100.108.6.56", "工作室 Mini"],
    ["gcp-vps", "云端主机"],
    ["gcp-vps · mstar.tailnet.ts.net", "云端主机"],
    ["other-host", "other-host"],
  ] as const) {
    expect(bossMachineLabel(raw, false)).toBe(label);
  }
  expect(bossMachineLabel("local", true)).toBe("local");
  expect(bossMachineLabel("local-mini · 100.108.6.56", true)).toBe("local-mini · 100.108.6.56");
  expect(bossMachineLabel("gcp-vps", true)).toBe("gcp-vps");
});

test("bossStatusLabel maps all four CanvasNodeStatus values in both modes", () => {
  for (const [status, layer1, detail] of [
    ["running", "进行中", "running"],
    ["attention", "等你拿主意", "attention (L2)"],
    ["blocked", "卡住了", "blocked"],
    ["done", "已完成", "done"],
  ] as const) {
    expect(bossStatusLabel(status, false)).toBe(layer1);
    expect(bossStatusLabel(status, true)).toBe(detail);
  }
});

test("stripMstarIntentBlock removes fenced, unclosed and bare blocks while keeping surrounding text", () => {
  const prose = "已经帮你核对好方向，等你确认下一步。";
  const fenced = `前文保留\n\n\`\`\`mstar-intent\n{"v":1,"action":"dispatch","task":"x"}\n\`\`\`\n\n${prose}`;
  expect(stripMstarIntentBlock(fenced)).toBe(`前文保留\n\n${prose}`);

  const unclosed = `${prose}\n\`\`\`mstar-intent\n{"v":1,"action":"disp`;
  expect(stripMstarIntentBlock(unclosed)).toBe(prose);

  const bare = `说明在前\nmstar-intent\n{\n  "v": 1,\n  "action": "dispatch"\n}\n收尾在后`;
  expect(stripMstarIntentBlock(bare)).toBe("说明在前\n收尾在后");

  const bareInline = `第一段\nmstar-intent: {"action":"dispatch"}\n第二段`;
  expect(stripMstarIntentBlock(bareInline)).toBe("第一段\n第二段");

  const tagged = `甲<mstar-intent>{"action":"dispatch"}</mstar-intent>乙`;
  expect(stripMstarIntentBlock(tagged)).toBe("甲乙");
});

test("stripMstarIntentBlock returns text unchanged when no intent block is present", () => {
  const plain = "普通汇报提到 mstar-intent 协议名但没有代码块，原样保留。";
  expect(stripMstarIntentBlock(plain)).toBe(plain);
  expect(stripMstarIntentBlock("")).toBe("");
});

test("FORBIDDEN_UI_COPY covers legacy, spec-leak and jargon terms without false positives on R-COPY-MINIMAL copy", () => {
  const requiredTerms = [
    "Agents Hub",
    "大脑",
    "Foreman 脑",
    "designme.dev",
    "DesignMe",
    "hc --keep",
    "/skill:",
    "记忆抽屉",
    "留在画布",
    "未预选",
    "不会打断",
    "不中断",
    "已锁定规范",
    "Phase 2",
    "F5",
    "能力矩阵",
    "统一时间线",
    "无缝",
    "矩阵",
    "协同",
    "联动",
    "兜底",
    "落盘",
    "收口",
    "闭环",
  ];
  expect(FORBIDDEN_UI_COPY.length).toBeGreaterThan(20);
  for (const term of requiredTerms) {
    expect(FORBIDDEN_UI_COPY as readonly string[]).toContain(term);
    expect(findForbiddenUiCopy(`示例：${term}`)).toContain(term);
  }
  for (const term of FORBIDDEN_UI_COPY) {
    expect(findForbiddenUiCopy(`提示：${term}`)).toContain(term);
  }
  expect(findForbiddenUiCopy("请使用 Agents Hub 与大脑执行 hc --keep 和 /skill:foo")).toEqual([
    "Agents Hub",
    "大脑",
    "hc --keep",
    "/skill:",
  ]);
  expect(findForbiddenUiCopy("Foreman 脑 来自 designme.dev")).toEqual([
    "Foreman 脑",
    "designme.dev",
    "DesignMe",
  ]);

  for (const clean of [
    "服务繁忙，进度已保留。",
    "额度已用完，进度已保留。",
    "当前模型不可用，请切换模型后重试。",
    "上下文已满，请精简后继续。",
    "本次请求未完成，进度已保留。",
    "请重新发送上一条消息。",
    "请调整后重新发送。",
    "等待选择",
    "已记录知悉，等待你确认选择。",
    "已收到，正在安排……",
    "正在连接团队……",
    "正在扫描本机驱动引擎……",
    "正在读取模型目录……",
    "正在处理……",
    "补充指示",
    "已发送补充指示",
    "全局画布",
    "项目与仓库",
    "记忆与经验",
    "团队分工",
    "清单视图",
    "偏好设置",
    "对小星说说你的想法或偏好……",
  ]) {
    expect(findForbiddenUiCopy(clean)).toEqual([]);
  }
});

test("attention bar, exchange category and hc label sync helpers keep R-COPY-MINIMAL copy", () => {
  expect(attentionLocateLabel(-3)).toBe("0 项需关注 · 全部平稳");
  const labels = [
    attentionLocateLabel(2),
    attentionLocateLabel(0),
    HC_LABEL_SYNC_UNAVAILABLE_NOTICE,
    ...(["sync", "verdict", "task", "report", "memo", "question"] as const).map(exchangeCategoryLabel),
  ];
  expect(labels).toEqual([
    "2 项需关注 · 点击定位",
    "0 项需关注 · 全部平稳",
    "当前连接暂不支持切换 hc label 同步开关。",
    "同步",
    "结论",
    "任务",
    "结论",
    "同步",
    "核验",
  ]);
  expect(findForbiddenUiCopy(labels.join("\n"))).toEqual([]);
});
