import { expect, test } from "nsh/test";
import {
  bossMachineLabel,
  bossRoleLabel,
  bossStatusLabel,
  navTabLabel,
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

test("bossRoleLabel maps factory roles and keeps unknown roles verbatim", () => {
  expect(bossRoleLabel("foreman", false)).toBe("总管");
  expect(bossRoleLabel("orche", false)).toBe("总管");
  expect(bossRoleLabel("pm", false)).toBe("开发");
  expect(bossRoleLabel("mgr", false)).toBe("核验");
  expect(bossRoleLabel("drt", false)).toBe("专项");
  expect(bossRoleLabel("外部协作", false)).toBe("外部协作");
  expect(bossRoleLabel("custom-lead", true)).toBe("custom-lead");
  expect(bossRoleLabel("pm", true)).toBe("开发");
});

test("bossMachineLabel hides raw machine identifiers except in detailMode", () => {
  expect(bossMachineLabel("local", false)).toBe("本机电脑");
  expect(bossMachineLabel("local-mini", false)).toBe("工作室 Mini");
  expect(bossMachineLabel("local-mini · 100.108.6.56", false)).toBe("工作室 Mini");
  expect(bossMachineLabel("gcp-vps", false)).toBe("云端主机");
  expect(bossMachineLabel("gcp-vps · mstar.tailnet.ts.net", false)).toBe("云端主机");
  expect(bossMachineLabel("other-host", false)).toBe("other-host");

  expect(bossMachineLabel("local", true)).toBe("local");
  expect(bossMachineLabel("local-mini · 100.108.6.56", true)).toBe("local-mini · 100.108.6.56");
  expect(bossMachineLabel("gcp-vps", true)).toBe("gcp-vps");
});

test("bossStatusLabel maps all four CanvasNodeStatus values in both modes", () => {
  expect(bossStatusLabel("running", false)).toBe("进行中");
  expect(bossStatusLabel("attention", false)).toBe("等你拿主意");
  expect(bossStatusLabel("blocked", false)).toBe("卡住了");
  expect(bossStatusLabel("done", false)).toBe("已完成");

  expect(bossStatusLabel("running", true)).toBe("running");
  expect(bossStatusLabel("attention", true)).toBe("attention (L2)");
  expect(bossStatusLabel("blocked", true)).toBe("blocked");
  expect(bossStatusLabel("done", true)).toBe("done");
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
  for (const term of requiredTerms) {
    expect(FORBIDDEN_UI_COPY as readonly string[]).toContain(term);
    expect(findForbiddenUiCopy(`示例：${term}`)).toContain(term);
  }
  for (const clean of [
    "服务繁忙，进度已保留。",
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

const LONE_ELLIPSIS = /(?<!…)…(?!…)/;
const NEGATIVE_SELF_DISCLAIMERS = ["无预选默认项", "没有发送回复", "未发送回复"] as const;

function expectCleanCopy(texts: readonly string[]): void {
  for (const text of texts) {
    expect(findForbiddenUiCopy(text)).toEqual([]);
    expect(LONE_ELLIPSIS.test(text)).toBe(false);
    for (const phrase of NEGATIVE_SELF_DISCLAIMERS) {
      expect(text.includes(phrase)).toBe(false);
    }
  }
}

function expectCopyRejected(text: string): void {
  let rejected = false;
  try {
    expectCleanCopy([text]);
  } catch {
    rejected = true;
  }
  expect(rejected).toBe(true);
}

test("expectCleanCopy enforces the full FORBIDDEN_UI_COPY, …… ellipsis and positive-copy rules", () => {
  expectCleanCopy([
    ...(["canvas", "repos", "memory", "team", "list", "settings"] as const).map((id) =>
      navTabLabel(id, false),
    ),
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
  ]);

  expect(FORBIDDEN_UI_COPY.length).toBeGreaterThan(20);
  for (const term of FORBIDDEN_UI_COPY) {
    expectCopyRejected(`提示：${term}`);
  }
  expectCopyRejected("正在处理…");
  expectCopyRejected("无预选默认项");
  expectCopyRejected("已记录知悉，仍待你的决定；没有发送回复。");
});
