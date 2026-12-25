import { expect, test } from "nsh/test";
import type { FactoryClusterItem, HubGateEventLine, L2DecisionCardItem } from "../console-state-v3";
import {
  normalizeSafeAction,
  SAFE_ACTION_NAMES,
  validateOpenUIAction,
} from "./actions";
import {
  detectFakeMetrics,
  findForbiddenCopy,
  hasForbiddenUiText,
  MAX_BOARD_COMPONENTS,
  MAX_BOARD_DEPTH,
  MAX_DSL_BYTES,
  OPENUI_COMPONENT_NAMES,
  OPENUI_LIBRARY_JSON_SCHEMA,
} from "./library-schema";
import {
  extractLiveRefQueries,
  isAllowedLiveRefQuery,
  LIVE_REF_QUERY_WHITELIST,
  parseLiveRefQueryExpr,
  resolveLiveRef,
  type LiveRefDataSource,
} from "./live-ref";
import {
  createIncrementalOpenUIParser,
  extractOpenUIDsl,
  parseOpenUIReply,
} from "./parser";
import {
  OPENUI_SMOKE_SCENARIOS,
  OPENUI_SYSTEM_PREFIX,
  OPENUI_THINKING_BASELINE,
  resolveOpenUIThinkingLevel,
} from "./prompt";

function sampleLiveSource(overrides: Partial<LiveRefDataSource> = {}): LiveRefDataSource {
  const cluster: FactoryClusterItem = {
    id: "f-alpha",
    name: "Alpha 工厂",
    repoLabel: "repo/alpha",
    featured: true,
    status: "blocked",
    statusText: "存在阻塞",
    mind: {
      id: "mind:f-alpha",
      factoryId: "f-alpha",
      label: "Mindcore · factory:f-alpha",
      rev: 7,
      cognitionCount: 4,
      cognitionNotes: ["偏好严格零预选"],
      candidates: [
        {
          id: "cand-1",
          principal: "owner",
          source: "pr-42",
          kind: "rule",
          text: "ActionBar 禁止硬编码 optionId",
          status: "pending",
        },
        {
          id: "cand-2",
          principal: "owner",
          source: "pr-41",
          kind: "note",
          text: "已归并项",
          status: "promoted",
        },
      ],
      liveConnected: true,
    },
    lanes: [
      {
        id: "f-alpha:lane:pm-1",
        orche: {
          id: "f-alpha:pm-1",
          factoryId: "f-alpha",
          parentId: "mind:f-alpha",
          kind: "orche",
          roleLabel: "pm",
          title: "PM 主线",
          addr: "pm-1",
          harness: "OMP (oh-my-pi)",
          model: "default-high",
          worktree: "feat/openui",
          status: "blocked",
          statusText: "阻塞",
          elapsed: "04:12",
          hetero: false,
          brief: "等待 L2 拍板",
          l2CardId: "l2-1",
          hasMStarView: false,
          mstarViewLabel: null,
          files: [],
          snippet: "",
          diff: "",
        },
        workers: [
          {
            id: "f-alpha:dev-1",
            factoryId: "f-alpha",
            parentId: "f-alpha:pm-1",
            kind: "worker",
            roleLabel: "fullstack-dev",
            title: "开发执行器",
            addr: "dev-1",
            harness: "Codex",
            model: "gpt-5-codex",
            worktree: "feat/openui",
            status: "running",
            statusText: "运行中",
            elapsed: "02:05",
            hetero: true,
            brief: "编写 schema 校验",
            l2CardId: null,
            hasMStarView: false,
            mstarViewLabel: null,
            files: [],
            snippet: "",
            diff: "",
          },
        ],
      },
    ],
    pendingL2Count: 1,
    activeWorkerCount: 2,
    hasOpenAlarm: true,
  };

  const l2Card: L2DecisionCardItem = {
    id: "l2-1",
    factoryId: "f-alpha",
    nodeId: "f-alpha:pm-1",
    shortLabel: "发布阻塞确认",
    tone: "blocked",
    badge: "L2 待拍板 · 阻塞升级",
    title: "Alpha 工厂：发布门禁阻塞",
    action: "选择处理方式",
    target: "Alpha 工厂",
    scope: "仅影响当前发布门禁",
    risk: "继续推进可能引发二次阻塞",
    reversible: "可随时在 Herdr 查看现场",
    options: [
      { id: "hold", label: "暂缓并人工复核", detail: "保持现场不动" },
      { id: "ack", label: "确认已知悉", detail: "不自动写入" },
    ],
    selectedOptionId: null,
    resolvedOptionId: null,
    resolvedAt: null,
  };

  const gateEvents: readonly HubGateEventLine[] = [
    { id: "g1", at: "10:00", text: "worker dev-1 -> running", zeroToken: true },
    { id: "g2", at: "10:01", text: "alarm l2-1 recorded", zeroToken: true },
  ];

  return {
    clusters: [cluster],
    pendingL2Cards: [l2Card],
    gateEvents,
    selectedFactoryId: "f-alpha",
    selectedNodeId: "f-alpha:pm-1",
    updatedAt: "2026-12-26T03:00:00Z",
    ...overrides,
  };
}

test("library schema defines exact 12 components with anyOf+$ref child slots", () => {
  expect(OPENUI_COMPONENT_NAMES.length).toBe(12);
  expect(Object.keys(OPENUI_LIBRARY_JSON_SCHEMA.properties ?? {})).toEqual([...OPENUI_COMPONENT_NAMES]);
  expect(Object.keys(OPENUI_LIBRARY_JSON_SCHEMA.$defs ?? {})).toEqual([...OPENUI_COMPONENT_NAMES]);

  // F4 Guardrail #2: every nested child-component slot MUST use anyOf + $ref, never bare object.
  for (const container of ["CanvasBoard", "SplitGrid"] as const) {
    const def = OPENUI_LIBRARY_JSON_SCHEMA.$defs?.[container];
    const childrenSchema = def?.properties?.children as {
      type?: string;
      items?: { type?: string; anyOf?: { $ref?: string }[] };
    };
    expect(childrenSchema.type).toBe("array");
    expect(childrenSchema.items?.type).toBe(undefined);
    const anyOf = childrenSchema.items?.anyOf ?? [];
    expect(anyOf.length).toBe(11);
    for (const entry of anyOf) {
      expect(typeof entry.$ref).toBe("string");
      expect(entry.$ref?.startsWith("#/$defs/")).toBe(true);
    }
  }
});

test("authority guard rejects orche and outbox sources", () => {
  const sample = `\`\`\`openui\nroot = CanvasBoard("OK", [Callout("hi", "info")])\n\`\`\``;
  const orcheRes = parseOpenUIReply({ text: sample, source: "orche" });
  expect(orcheRes.kind).toBe("rejected");
  if (orcheRes.kind === "rejected") {
    expect(orcheRes.code).toBe("OPENUI_AUTHORITY_DENIED");
  }

  const outboxRes = parseOpenUIReply({ text: sample, source: "outbox" });
  expect(outboxRes.kind).toBe("rejected");
  if (outboxRes.kind === "rejected") {
    expect(outboxRes.code).toBe("OPENUI_AUTHORITY_DENIED");
  }
});

test("S6 plain-QA suppression returns plain_text without spawning CanvasBoard", () => {
  const qa = "当前时间是 03:20，一切平稳运行。";
  expect(extractOpenUIDsl(qa)).toBe(null);
  const res = parseOpenUIReply({ text: qa, source: "assistant" });
  expect(res.kind).toBe("plain_text");
  if (res.kind === "plain_text") {
    expect(res.text).toBe(qa);
  }
});

test("streaming 20/40/60/80/100% chunks and malformed trailing line never throw", () => {
  const full = [
    "```openui",
    'root = CanvasBoard("跨工厂总览", [',
    '  MetricStrip([{ label: "工厂", value: "live", queryRef: "factory.live" }]),',
    '  SplitGrid([',
    '    FactoryLiveCard("f-alpha", null, "Alpha", "实时", "orche.live?factoryId=f-alpha"),',
    '    MindCandidateCard("f-alpha", "Mindcore", "mind.candidates?factoryId=f-alpha")',
    "  ]),",
    '  ActionBar([{ label: "打开视图", action: "open_mstar_view", tone: "primary" }])',
    '], "实时回填")',
    "```",
  ].join("\n");

  const parser = createIncrementalOpenUIParser("assistant", "surf-stream");
  const fractions = [0.2, 0.4, 0.6, 0.8, 1.0];
  let prevLen = 0;
  let lastOutcome = parser.push("", false);
  for (const frac of fractions) {
    const end = Math.ceil(full.length * frac);
    const chunk = full.slice(prevLen, end);
    prevLen = end;
    lastOutcome = parser.push(chunk, frac === 1.0);
    expect(lastOutcome.kind === "board" || lastOutcome.kind === "fallback" || lastOutcome.kind === "plain_text").toBe(true);
  }
  expect(lastOutcome.kind).toBe("board");
  if (lastOutcome.kind === "board") {
    expect(lastOutcome.title).toBe("跨工厂总览");
    expect(lastOutcome.liveRefs.length).toBe(3);
  }

  // Malformed trailing line must not throw and must yield board or fallback cleanly.
  const broken = `${full}\nthis is %%% invalid trailing garbage {{{`;
  const brokenRes = parseOpenUIReply({ text: broken, source: "assistant", streaming: true });
  expect(brokenRes.kind === "board" || brokenRes.kind === "fallback").toBe(true);
});

test("completely malformed DSL and oversized DSL yield graceful fallback", () => {
  const malformed = "```openui\nroot = CanvasBoard(!!!BROKEN\n```";
  const res = parseOpenUIReply({ text: malformed, source: "assistant" });
  expect(res.kind === "fallback" || res.kind === "board").toBe(true);

  const nonCanvasRoot = "```openui\nroot = Callout(\"not board\", \"info\")\n```";
  const nonRootRes = parseOpenUIReply({ text: nonCanvasRoot, source: "assistant" });
  expect(nonRootRes.kind).toBe("fallback");

  const huge = `\`\`\`openui\nroot = CanvasBoard("${"A".repeat(MAX_DSL_BYTES + 100)}", [])\n\`\`\``;
  const hugeRes = parseOpenUIReply({ text: huge, source: "assistant" });
  expect(hugeRes.kind).toBe("fallback");
});

test("component cap (48) and depth cap (6) are strictly enforced", () => {
  const callouts = Array.from({ length: 60 }, (_, i) => `Callout("item-${i}", "info")`).join(", ");
  const wide = `root = CanvasBoard("Wide", [${callouts}])`;
  const wideRes = parseOpenUIReply({ text: wide, source: "assistant" });
  expect(wideRes.kind).toBe("board");
  if (wideRes.kind === "board") {
    expect(wideRes.componentCount).toBe(MAX_BOARD_COMPONENTS);
    expect(wideRes.warnings.some((w) => w.code === "COMPONENT_CAP_EXCEEDED")).toBe(true);
  }

  // Nest SplitGrid deeper than MAX_BOARD_DEPTH = 6.
  let nested = `Callout("leaf", "info")`;
  for (let i = 0; i < 8; i++) {
    nested = `SplitGrid([${nested}])`;
  }
  const deep = `root = CanvasBoard("Deep", [${nested}])`;
  const deepRes = parseOpenUIReply({ text: deep, source: "assistant" });
  expect(deepRes.kind).toBe("board");
  if (deepRes.kind === "board") {
    expect(deepRes.warnings.some((w) => w.code === "DEPTH_CAP_EXCEEDED")).toBe(true);
    expect(deepRes.componentCount <= MAX_BOARD_DEPTH).toBe(true);
  }
});

test("Live-Ref whitelist resolves 5 allowed queries at 0 Token and denies unknown", () => {
  expect(LIVE_REF_QUERY_WHITELIST.length).toBe(5);
  expect(isAllowedLiveRefQuery("factory.live")).toBe(true);
  expect(isAllowedLiveRefQuery("shell.exec")).toBe(false);

  const denied = parseLiveRefQueryExpr(`Query("shell.exec")`);
  expect(denied.ok).toBe(false);
  if (!denied.ok) {
    expect(denied.code).toBe("LIVE_REF_QUERY_DENIED");
  }

  const source = sampleLiveSource();

  for (const raw of [
    "factory.live",
    `Query("orche.live", { factoryId: "f-alpha" })`,
    "view.brief?nodeId=f-alpha:pm-1",
    "mind.candidates?factoryId=f-alpha",
    "inbox.pending",
  ]) {
    const parsed = parseLiveRefQueryExpr(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) continue;
    const resolved = resolveLiveRef(parsed.query, source);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) continue;
    expect(resolved.tokenCost).toBe(0);
    if (resolved.data.kind === "factory.live") {
      expect(resolved.data.factories[0].pendingL2Count).toBe(1);
    }
    if (resolved.data.kind === "mind.candidates") {
      expect(resolved.data.minds[0].rev).toBe(7);
      expect(resolved.data.minds[0].pendingCandidates.length).toBe(1);
    }
    if (resolved.data.kind === "inbox.pending") {
      expect(resolved.data.inbox.gateEventCount).toBe(2);
    }
  }

  // Zero-token live refresh reflects updated snapshot immediately.
  const updatedSource = sampleLiveSource({
    clusters: [{ ...source.clusters[0], pendingL2Count: 0, status: "running", statusText: "运行中" }],
    pendingL2Cards: [],
  });
  const parsedInbox = parseLiveRefQueryExpr("inbox.pending");
  expect(parsedInbox.ok).toBe(true);
  if (parsedInbox.ok) {
    const refreshed = resolveLiveRef(parsedInbox.query, updatedSource);
    expect(refreshed.ok).toBe(true);
    if (refreshed.ok && refreshed.data.kind === "inbox.pending") {
      expect(refreshed.data.inbox.pendingL2Count).toBe(0);
    }
  }

  // Extract Live-Ref queries from parsed board.
  const refs = extractLiveRefQueries({
    type: "element",
    typeName: "CanvasBoard",
    props: {
      children: [
        { type: "element", typeName: "FactoryLiveCard", props: { queryRef: "factory.live" } },
        { type: "element", typeName: "MindCandidateCard", props: { queryRef: "mind.candidates" } },
        { type: "element", typeName: "Callout", props: { queryRef: "evil.query" } },
      ],
    },
  });
  expect(refs.map((r) => r.name)).toEqual(["factory.live", "mind.candidates"]);
});

test("action whitelist allows safe actions, blocks dangerous ones, and blocks ActionBar decide_l2 optionId", () => {
  expect(SAFE_ACTION_NAMES.length).toBe(7);

  for (const safe of [
    "open_mstar_view",
    "focus_herdr",
    "inspect_mind",
    "pin_board",
    "dismiss_board",
    "@ToAssistant",
  ]) {
    const res = validateOpenUIAction({ label: safe, action: safe }, "ActionBar");
    expect(res.ok).toBe(true);
  }

  const cardDecision = normalizeSafeAction(
    { label: "确认", action: "decide_l2", params: { cardId: "l2-1", optionId: "hold" } },
    "DecisionCard",
  );
  expect(cardDecision.ok).toBe(true);
  if (cardDecision.ok && cardDecision.value.action === "decide_l2") {
    expect(cardDecision.value.requiresHumanConfirmation).toBe(true);
    expect(cardDecision.value.navigationOnly).toBe(false);
  }

  // F4 Guardrail #3: ActionBar MUST reject decide_l2 with hardcoded optionId.
  const barHardcoded = validateOpenUIAction(
    { label: "一键暂缓", action: "decide_l2", params: { cardId: "l2-1", optionId: "hold" } },
    "ActionBar",
  );
  expect(barHardcoded.ok).toBe(false);
  if (!barHardcoded.ok) {
    expect(barHardcoded.code).toBe("ACTION_DECIDE_L2_PRESELECTION_FORBIDDEN");
  }

  // Also rejected inside parser sanitization of ActionBar.
  const dslWithBadAction = `root = CanvasBoard("Bad", [
    ActionBar([
      { label: "偷跑拍板", action: "decide_l2", params: { cardId: "l2-1", optionId: "ack" } },
      { label: "安全打开", action: "open_mstar_view", params: { factoryId: "f-alpha" } }
    ])
  ])`;
  const parsed = parseOpenUIReply({ text: dslWithBadAction, source: "assistant" });
  expect(parsed.kind).toBe("board");
  if (parsed.kind === "board") {
    const bar = (parsed.root.props.children as { props: { actions: { action: string }[] } }[])[0];
    expect(bar.props.actions.map((a) => a.action)).toEqual(["open_mstar_view"]);
    expect(parsed.warnings.some((w) => w.message.includes("ACTION_DECIDE_L2_PRESELECTION_FORBIDDEN"))).toBe(true);
  }

  const mutation = validateOpenUIAction({ action: "Mutation" }, "ActionBar");
  expect(mutation.ok).toBe(false);
  if (!mutation.ok) expect(mutation.code).toBe("ACTION_MUTATION_FORBIDDEN");

  const openUrl = validateOpenUIAction({ action: "@OpenUrl", params: { url: "https://evil.test" } }, "ActionBar");
  expect(openUrl.ok).toBe(false);
  if (!openUrl.ok) expect(openUrl.code).toBe("ACTION_URL_FORBIDDEN");

  const httpParam = validateOpenUIAction(
    { action: "open_mstar_view", params: { path: "http://evil.test/x" } },
    "ActionBar",
  );
  expect(httpParam.ok).toBe(false);
  if (!httpParam.ok) expect(httpParam.code).toBe("ACTION_URL_FORBIDDEN");

  const evalRes = validateOpenUIAction({ action: "eval" }, "ActionBar");
  expect(evalRes.ok).toBe(false);
  if (!evalRes.ok) expect(evalRes.code).toBe("ACTION_INJECTION_FORBIDDEN");

  const scriptRes = validateOpenUIAction(
    { action: "@ToAssistant", params: { message: "<script>alert(1)</script>" } },
    "ActionBar",
  );
  expect(scriptRes.ok).toBe(false);
  if (!scriptRes.ok) expect(scriptRes.code).toBe("ACTION_INJECTION_FORBIDDEN");

  const unknown = validateOpenUIAction({ action: "drop_database" }, "ActionBar");
  expect(unknown.ok).toBe(false);
  if (!unknown.ok) expect(unknown.code).toBe("ACTION_UNKNOWN");
});

test("DecisionCard strips forbidden preselection fields during parsing", () => {
  const dsl = `root = CanvasBoard("L2", [
    DecisionCard(
      "确认策略",
      "选择动作",
      "f-alpha",
      "仅限当前分支",
      "存在风险",
      "可回滚",
      [
        { id: "opt-a", label: "选项A", detail: "说明A", selected: true },
        { id: "opt-b", label: "选项B", detail: "说明B" }
      ],
      "card-1",
      "b1",
      "attention"
    )
  ])`;
  const res = parseOpenUIReply({ text: dsl, source: "assistant" });
  expect(res.kind).toBe("board");
  if (res.kind === "board") {
    const card = (res.root.props.children as { props: { options: Record<string, unknown>[] } }[])[0];
    expect(card.props.options[0].selected).toBe(undefined);
    expect(res.warnings.some((w) => w.code === "DECISION_CARD_PRESELECTION_STRIPPED")).toBe(true);
  }
});

test("forbidden copy and fake metric detectors flag violations without false positives on zoom", () => {
  expect(hasForbiddenUiText("欢迎使用 Agents Hub 大脑")).toBe(true);
  expect(findForbiddenCopy("运行 hc --keep 或 /skill:x").length).toBeGreaterThanOrEqual(2);
  expect(findForbiddenCopy("来自 designme.dev")).toEqual(["designme.dev"]);
  expect(hasForbiddenUiText("Morning Star Factory 产线运行中")).toBe(false);

  expect(detectFakeMetrics("预计完成 12 分钟，ETA 15:00").length).toBeGreaterThanOrEqual(2);
  expect(detectFakeMetrics("当前进度 85%，预估费用 $12.50").length).toBeGreaterThanOrEqual(2);
  expect(detectFakeMetrics("画布缩放 100%").length).toBe(0);
  expect(detectFakeMetrics("已运行 04:12").length).toBe(0);
});

test("prompt thinking guard enforces F4 baseline and exposes 6 smoke scenarios", () => {
  expect(OPENUI_THINKING_BASELINE).toBe("low");
  expect(resolveOpenUIThinkingLevel()).toEqual({ level: "low", clamped: false });
  expect(resolveOpenUIThinkingLevel("off")).toEqual({ level: "off", clamped: false });
  expect(resolveOpenUIThinkingLevel("low")).toEqual({ level: "low", clamped: false });

  const high = resolveOpenUIThinkingLevel("high");
  expect(high.level).toBe("low");
  expect(high.clamped).toBe(true);
  expect(typeof high.warning).toBe("string");

  const medium = resolveOpenUIThinkingLevel("medium");
  expect(medium.level).toBe("low");
  expect(medium.clamped).toBe(true);

  expect(OPENUI_SMOKE_SCENARIOS.length).toBe(6);
  expect(OPENUI_SMOKE_SCENARIOS.find((s) => s.id === "S6")?.expectBoard).toBe(false);
  expect(OPENUI_SYSTEM_PREFIX.includes("root = CanvasBoard(")).toBe(true);
  expect(hasForbiddenUiText(OPENUI_SYSTEM_PREFIX)).toBe(false);
});

test("SEC-02: ActionBar decide_l2 rejects case-insensitive option keys and deep nesting fails closed", () => {
  for (const key of ["OptionId", "CHOICE", "SelectedOptionId", "Preselected", "DefaultOptionId"]) {
    const res = validateOpenUIAction(
      { label: "shortcut", action: "decide_l2", params: { cardId: "l2-1", [key]: "hold" } },
      "ActionBar",
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("ACTION_DECIDE_L2_PRESELECTION_FORBIDDEN");
    }
  }

  // Deep nesting > 6 must fail closed (rejected instead of silently returning ok).
  let deepAt7: Record<string, unknown> = { cardId: "l2-1" };
  for (let i = 0; i < 7; i++) {
    deepAt7 = { nested: deepAt7 };
  }
  const deepRes7 = validateOpenUIAction(
    { label: "deep", action: "decide_l2", params: deepAt7 },
    "ActionBar",
  );
  expect(deepRes7.ok).toBe(false);
  if (!deepRes7.ok) {
    expect(deepRes7.code).toBe("ACTION_DECIDE_L2_PRESELECTION_FORBIDDEN");
  }

  let deepAt9: Record<string, unknown> = { cardId: "l2-1" };
  for (let i = 0; i < 9; i++) {
    deepAt9 = { nested: deepAt9 };
  }
  const deepRes9 = validateOpenUIAction(
    { label: "deep9", action: "decide_l2", params: deepAt9 },
    "ActionBar",
  );
  expect(deepRes9.ok).toBe(false);
  if (!deepRes9.ok) {
    expect(deepRes9.code).toBe("ACTION_INJECTION_FORBIDDEN");
  }

  // Parameterless ActionBar decide_l2 stays navigationOnly: true.
  const navOnly = validateOpenUIAction(
    { label: "前往拍板", action: "decide_l2", params: { cardId: "l2-1" } },
    "ActionBar",
  );
  expect(navOnly.ok).toBe(true);
  if (navOnly.ok && navOnly.value.action === "decide_l2") {
    expect(navOnly.value.navigationOnly).toBe(true);
  }
});

test("SEC-03: blocks dangerous URL schemes and invalid ArtifactLink paths/ids", () => {
  for (const badUrl of [
    "data:text/plain;base64,SGVsbG8=",
    "file:///etc/passwd",
    "ftp://example.com/a",
    "ws://localhost:8080/ws",
    "wss://evil.example/ws",
    "  //evil.com/phish",
    "vbscript:msgbox(1)",
  ]) {
    const res = validateOpenUIAction(
      { action: "open_mstar_view", params: { path: badUrl } },
      "ActionBar",
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("ACTION_URL_FORBIDDEN");
    }
  }

  for (const badLink of [
    `ArtifactLink("bad-dotdot", "mstar_view", "f-alpha", "n1", "docs/../secret.md")`,
    `ArtifactLink("bad-abs", "mstar_view", "f-alpha", "n1", "/etc/passwd")`,
    `ArtifactLink("bad-query", "mstar_view", "f-alpha", "n1", "docs/a.md?x=1")`,
    `ArtifactLink("bad-hash", "mstar_view", "f-alpha", "n1", "docs/a.md#top")`,
    `ArtifactLink("bad-proto", "mstar_view", "f-alpha", "n1", "//evil.com/x")`,
    `ArtifactLink("bad-data", "mstar_view", "f-alpha", "n1", "data:text/plain,hi")`,
    `ArtifactLink("bad-fid", "mstar_view", "../f-alpha", "n1", "docs/a.md")`,
    `ArtifactLink("bad-nid", "mstar_view", "f-alpha", "n1?x=1", "docs/a.md")`,
    `ArtifactLink("bad-pid", "mstar_view", "f-alpha", "n1", "docs/a.md", "p1#frag")`,
  ]) {
    const parsed = parseOpenUIReply({
      text: `root = CanvasBoard("Links", [${badLink}])`,
      source: "assistant",
    });
    expect(parsed.kind).toBe("board");
    if (parsed.kind === "board") {
      expect((parsed.root.props.children as unknown[]).length).toBe(0);
      expect(parsed.warnings.some((w) => w.code === "ARTIFACT_LINK_REJECTED")).toBe(true);
    }
  }
});

test("SEC-04: strips __proto__, constructor, and prototype without polluting Object.prototype", () => {
  const nastyParams = JSON.parse(
    '{"factoryId":"f-alpha","__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"evil":2}}',
  ) as Record<string, unknown>;
  const actionRes = validateOpenUIAction(
    { label: "safe", action: "open_mstar_view", params: nastyParams },
    "ActionBar",
  );
  expect(actionRes.ok).toBe(true);
  if (actionRes.ok) {
    expect(Object.prototype.hasOwnProperty.call(actionRes.value.params, "__proto__")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(actionRes.value.params, "constructor")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(actionRes.value.params, "prototype")).toBe(false);
    expect(actionRes.value.params.factoryId).toBe("f-alpha");
  }
  expect(({} as Record<string, unknown>).polluted).toBe(undefined);

  const dsl = `root = CanvasBoard("Proto", [
    Callout("hello", "info"),
    ActionBar([{
      label: "open",
      action: "open_mstar_view",
      params: { factoryId: "f-alpha", "__proto__": { polluted: true }, "constructor": { bad: 1 }, "prototype": { evil: 2 } }
    }])
  ])`;
  const parsed = parseOpenUIReply({ text: dsl, source: "assistant" });
  expect(parsed.kind).toBe("board");
  if (parsed.kind === "board") {
    const bar = (parsed.root.props.children as { props: { actions: { params: Record<string, unknown> }[] } }[])[1];
    expect(Object.prototype.hasOwnProperty.call(bar.props.actions[0].params, "__proto__")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(bar.props.actions[0].params, "constructor")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(bar.props.actions[0].params, "prototype")).toBe(false);
  }
  expect(({} as Record<string, unknown>).polluted).toBe(undefined);
});

test("W4: Query(\"factory.live\", { factoryId: \"f1\" }) preserves factoryId scope through AST unwrap", () => {
  const topLevelDsl = [
    `q = Query("factory.live", { factoryId: "f1" })`,
    `root = CanvasBoard("Scoped", [FactoryLiveCard("f1", null, "F1", "note", q)])`,
  ].join("\n");
  const parsed = parseOpenUIReply({ text: topLevelDsl, source: "assistant" });
  expect(parsed.kind).toBe("board");
  if (parsed.kind === "board") {
    const card = (parsed.root.props.children as { props: { queryRef?: string } }[])[0];
    expect(card.props.queryRef).toContain("factoryId");
    expect(card.props.queryRef).toContain("f1");
    expect(parsed.liveRefs.length).toBe(1);
    expect(parsed.liveRefs[0].name).toBe("factory.live");
    expect(parsed.liveRefs[0].factoryId).toBe("f1");
  }

  const stringExprDsl = `root = CanvasBoard("ScopedStr", [
    FactoryLiveCard("f1", null, "F1", "note", "Query(\\"factory.live\\", { factoryId: \\"f1\\" })")
  ])`;
  const parsedStr = parseOpenUIReply({ text: stringExprDsl, source: "assistant" });
  expect(parsedStr.kind).toBe("board");
  if (parsedStr.kind === "board") {
    expect(parsedStr.liveRefs.length).toBe(1);
    expect(parsedStr.liveRefs[0].name).toBe("factory.live");
    expect(parsedStr.liveRefs[0].factoryId).toBe("f1");
  }
});
