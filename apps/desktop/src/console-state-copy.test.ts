import { expect, test } from "nsh/test";
import {
  bossMachineLabel,
  bossRoleLabel,
  bossStatusLabel,
  navTabLabel,
  stripMstarIntentBlock,
} from "./console-state-copy";

test("navTabLabel keeps boss labels for all four tabs in both Layer 1 and Layer 2", () => {
  expect(navTabLabel("canvas", false)).toBe("全局看板");
  expect(navTabLabel("templates", false)).toBe("团队分工");
  expect(navTabLabel("list", false)).toBe("列表视图");
  expect(navTabLabel("settings", false)).toBe("偏好设置");

  expect(navTabLabel("canvas", true)).toBe("全局看板");
  expect(navTabLabel("templates", true)).toBe("团队分工");
  expect(navTabLabel("list", true)).toBe("列表视图");
  expect(navTabLabel("settings", true)).toBe("偏好设置");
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
