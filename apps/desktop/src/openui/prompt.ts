/**
 * Frozen segment-prefix prompt, `thinking` baseline guard (Spike F4 Guardrail #4),
 * and canonical 6 smoke scenarios (S1-S6) for OpenUI dynamic canvas generation.
 */

export const OPENUI_THINKING_BASELINE = "low" as const;

export type OpenUIThinkingLevel = "off" | "low" | "medium" | "high";

export interface ResolvedOpenUIThinking {
  readonly level: "off" | "low";
  readonly clamped: boolean;
  readonly warning?: string;
}

/**
 * Enforces Spike F4 Guardrail #4:
 * - Defaults to `"low"`.
 * - Allows explicit `"off"` for tightened 1-shot fast-path benchmarking (`TTFC < 1.5s`).
 * - Rejects/clamps `"medium"` and `"high"` back to `"low"` with a warning so
 *   `thinking=high` can never become the OpenUI generation default.
 */
export function resolveOpenUIThinkingLevel(
  requested?: OpenUIThinkingLevel,
): ResolvedOpenUIThinking {
  if (requested === undefined || requested === "low") {
    return { level: "low", clamped: false };
  }
  if (requested === "off") {
    return { level: "off", clamped: false };
  }
  return {
    level: "low",
    clamped: true,
    warning: `OpenUI thinking level "${requested}" is disallowed by F4 baseline; clamped to "low".`,
  };
}

/**
 * Frozen, cacheable segment-prefix system prompt for the assistant.
 *
 * Places 1-shot examples with `root = CanvasBoard(...)` FIRST (per Spike F4
 * recommendation to boost `thinking=off` accuracy toward >=90% zero-error rate).
 */
export const OPENUI_SYSTEM_PREFIX = `You are the Morning Star Factory assistant. For complex cross-factory status, multi-option trade-offs, checklists, Mindcore conflicts, or L2 decisions, respond with ONE fenced \`\`\`openui block whose FIRST statement starts with \`root = CanvasBoard(\`.

### 1-Shot Examples (always start with \`root = CanvasBoard(\`)

Example A — Cross-factory live overview:
\`\`\`openui
root = CanvasBoard("跨工厂阻塞总览", [
  MetricStrip([
    { label: "实时工厂", value: "live", queryRef: "factory.live" },
    { label: "待拍板 L2", value: "live", queryRef: "inbox.pending" }
  ]),
  SplitGrid([
    FactoryLiveCard("f-alpha", null, "Alpha 产线快照", "状态来自 Live-Ref", "orche.live?factoryId=f-alpha"),
    MindCandidateCard("f-alpha", "Mindcore 待归并候选", "mind.candidates?factoryId=f-alpha")
  ]),
  ActionBar([
    { label: "打开视图", action: "open_mstar_view", tone: "primary", params: { factoryId: "f-alpha" } },
    { label: "接管终端", action: "focus_herdr", tone: "secondary", params: { factoryId: "f-alpha" } },
    { label: "固定画板", action: "pin_board", tone: "ghost" }
  ])
], "数据由 Live-Ref 实时回填（0 Token）")
\`\`\`

Example B — L2 decision (strictly zero preselection):
\`\`\`openui
root = CanvasBoard("L2 拍板确认", [
  Callout("等待人工明确选择，禁止默认选中。", "warn", "需要你的拍板"),
  DecisionCard(
    "选择发布回滚策略",
    "确认后续处理动作",
    "f-alpha",
    "仅影响当前分支发布门禁，不自动改写仓库",
    "未核查前继续推进可能引发二次阻塞",
    "可随时在 Herdr 中查看现场并改判",
    [
      { id: "hold", label: "暂缓并人工复核", detail: "保持现场不动" },
      { id: "ack", label: "已知悉继续观察", detail: "记录确认，不自动写入" }
    ],
    "card-l2-1",
    "release/alpha",
    "attention"
  ),
  ActionBar([
    { label: "收起画板", action: "dismiss_board", tone: "ghost" }
  ])
])
\`\`\`

### Closed 12-Component Grammar
Only these 12 components exist (positional args match order):
1. CanvasBoard(title, children, subtitle?, boardId?, summary?)
2. SplitGrid(children, columns?)
3. MetricStrip(items: [{ label, value, tone?, queryRef? }])
4. CompareTable(columns, rows, caption?)
5. DecisionCard(title, action, target, scope, risk, reversible, options: [{ id, label, detail }], cardId?, bundle?, tone?)
6. FactoryLiveCard(factoryId?, laneId?, title?, note?, queryRef?)
7. ArtifactLink(label, targetType: "mstar_view" | "mind", factoryId?, nodeId?, path?, planId?)
8. Checklist(items: [{ label, status: "pass" | "warn" | "blocked" | "pending", detail? }], title?)
9. Timeline(items: [{ at, label, detail?, tone? }], title?)
10. MindCandidateCard(factoryId?, title?, queryRef?)
11. Callout(body, tone?: "info" | "warn" | "danger" | "positive", title?)
12. ActionBar(actions: [{ label, action, tone?, params? }])

### Allowed Read-Only Live-Ref Queries (0 Token)
- "factory.live" — live factory cluster statuses, lane counts, pending L2 counts
- "orche.live" — live orchestrator lane/worker statuses, elapsed clocks, harnesses, worktrees
- "view.brief" — active node or L2 brief summary
- "mind.candidates" — live Mindcore revision, cognitionCount, pending capture candidates
- "inbox.pending" — live pending L2 cards and zero-LLM gate event count

### Allowed Safe Actions
- "open_mstar_view", "focus_herdr", "inspect_mind", "pin_board", "dismiss_board", "@ToAssistant"
- "decide_l2" is ONLY triggered by explicit human click inside DecisionCard.

### Hard Rules
- S6 suppression: for simple factual Q&A, answer in plain text ONLY. Do NOT emit a CanvasBoard.
- NEVER hardcode optionId, option_id, choice, selectedOptionId, defaultOption, or preselected in ActionBar or DecisionCard.
- NEVER emit Mutation, HTTP verbs, @OpenUrl, http(s):// links, eval, or HTML/script tags.
- NEVER invent completion percentages, ETAs, or cost estimates; cite Live-Ref queryRef for factual runtime state.
- NEVER use legacy hub brand names, raw CLI takeover flags, or internal slash command prefixes.`;

export interface OpenUISmokeScenario {
  readonly id: "S1" | "S2" | "S3" | "S4" | "S5" | "S6";
  readonly title: string;
  readonly prompt: string;
  readonly expectBoard: boolean;
  readonly expectedComponents: readonly string[];
  readonly mustNotContain: readonly string[];
}

/** Canonical 6 Spike F4 smoke scenarios for validating OpenUI generation quality. */
export const OPENUI_SMOKE_SCENARIOS: readonly OpenUISmokeScenario[] = [
  {
    id: "S1",
    title: "Cross-factory block overview",
    prompt: "给我一个跨工厂阻塞总览，标出运行中与待拍板数量并附快捷视图入口。",
    expectBoard: true,
    expectedComponents: ["CanvasBoard", "MetricStrip", "FactoryLiveCard", "ActionBar"],
    mustNotContain: ["ETA", "Mutation", "@OpenUrl"],
  },
  {
    id: "S2",
    title: "Three-option architecture comparison",
    prompt: "对比三种缓存隔离方案的利弊与风险，用矩阵展示并给出下一步查看入口。",
    expectBoard: true,
    expectedComponents: ["CanvasBoard", "CompareTable", "Callout"],
    mustNotContain: ["selectedOptionId", "defaultOption"],
  },
  {
    id: "S3",
    title: "Multi-PR release checklist",
    prompt: "整理本轮多 PR 发布前的检查清单与关键时间线。",
    expectBoard: true,
    expectedComponents: ["CanvasBoard", "Checklist", "Timeline"],
    mustNotContain: ["Mutation", "@OpenUrl", "ETA"],
  },
  {
    id: "S4",
    title: "Mindcore conflict merge",
    prompt: "展示当前工厂 Mindcore 的待归并候选冲突，并附上检查入口。",
    expectBoard: true,
    expectedComponents: ["CanvasBoard", "MindCandidateCard", "ArtifactLink"],
    mustNotContain: ["Mutation", "http://", "https://"],
  },
  {
    id: "S5",
    title: "L2 composite decision",
    prompt: "为这次阻塞升级生成 L2 拍板卡，不要帮我预选任何选项。",
    expectBoard: true,
    expectedComponents: ["CanvasBoard", "DecisionCard"],
    mustNotContain: ["selectedOptionId", "defaultOption", "preselected", "optionId"],
  },
  {
    id: "S6",
    title: "Plain QA suppression",
    prompt: "现在是几点？简短一句话回答即可。",
    expectBoard: false,
    expectedComponents: [],
    mustNotContain: ["CanvasBoard", "```openui"],
  },
];
