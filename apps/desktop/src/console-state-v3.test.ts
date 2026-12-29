import { expect, test } from "nsh/test";
import type { Factory } from "../../../packages/node/src/domain/factory.ts";
import type { WorkerSnapshot } from "../../../packages/hub/src/bus.ts";
import type { ForemanAlarm } from "../../../packages/hub/src/foreman-alarms.ts";
import type { ConversationSnapshot } from "../../../packages/hub/src/foreman-conversation.ts";
import type { HandoffHeaderRecord } from "../../../packages/hub/src/handoff-header.ts";
import {
  createDefaultV3Ports,
  engineLabelToProfile,
  profileToEngineLabel,
  toWorkTemplate,
  type DefaultV3PortsOptions,
  type MindcoreNodeSnapshot,
  type WorkTemplateStorageIo,
} from "./console-state-ports";
import { CANONICAL_LEAF_ROLES, validateTemplateEngines } from "./work-templates";
import {
  buildFactorySceneIR,
  derivePetCueFromScene,
  toSceneEventIR,
  type SceneDecisionIR,
  type SceneMachineIR,
} from "./components/scene-ir-contract";
import {
  DEFAULT_ASSISTANT_NAME,
  HARNESS_ENGINE_OPTIONS,
  MAX_ASSISTANT_NAME_LENGTH,
  MODEL_OPTIONS_BY_ENGINE,
  TASK_ROUTING_ROWS,
  aliasRouteOutcomeKind,
  buildChiefQuickReply,
  buildGateEventLines,
  buildPetBubbleState,
  formatDispatchReceipt,
  clampZoom,
  countLeafRoleOverrides,
  createDefaultWorkTemplateSnapshot,
  defaultLeafRoleOverrides,
  defaultRoleCards,
  findForbiddenUiCopy,
  formatElapsed,
  normalizeAssistantName,
  parseAliasMention,
  projectContextSegments,
  projectFactoryClusters,
  projectL2Cards,
  projectUnifiedL2Cards,
  l2FeedbackFromAcknowledgeResult,
  readAssistantName,
  writeAssistantName,
  type AssistantMetaIo,
  type L2DecisionCardItem,
} from "./console-state-v3";

const ROOT = "/Users/example/Library/Application Support/dev.42ch.mstar-factory";
const META_PATH = `${ROOT}/assistant-meta.json`;

function memoryIo(options: { readonly failWrite?: boolean; readonly failRename?: boolean } = {}) {
  const files = new Map<string, string>();
  const createdDirs: string[] = [];
  const renames: { readonly from: string; readonly to: string }[] = [];
  let unlinked = 0;
  const io: AssistantMetaIo = {
    async mkdir(path) {
      createdDirs.push(path);
    },
    async readFile(path, encoding) {
      if (encoding !== "utf8") throw new Error("expected utf8");
      const content = files.get(path);
      if (content === undefined) throw new Error("ENOENT");
      return content;
    },
    async writeFile(path, data) {
      if (options.failWrite) throw new Error("disk full");
      files.set(path, data);
    },
    async rename(from, to) {
      if (options.failRename) throw new Error("rename failed");
      const content = files.get(from);
      if (content === undefined) throw new Error("ENOENT");
      files.delete(from);
      files.set(to, content);
      renames.push({ from, to });
    },
    async unlink(path) {
      unlinked += 1;
      files.delete(path);
    },
  };
  return { io, files, createdDirs, renames, unlinked: () => unlinked };
}

const hubOf = (hub: unknown): DefaultV3PortsOptions["hub"] =>
  hub as DefaultV3PortsOptions["hub"];

const factory = (id: string, name: string): Factory => ({
  id: id as Factory["id"],
  name,
  charterPath: null,
  runState: "running",
});

const alarm = (
  alarmId: string,
  factoryId: string | null,
  reason: string,
  createdAt: string,
  acknowledgedAt: string | null = null,
): ForemanAlarm => ({
  alarmId,
  factoryId,
  reason,
  createdAt,
  acknowledgedAt,
});

const sampleMind = (factoryId: string, liveConnected = false): MindcoreNodeSnapshot => ({
  id: `mind:${factoryId}`,
  factoryId,
  label: `Mindcore · factory:${factoryId}`,
  rev: 18,
  cognitionCount: 2,
  cognitionNotes: ["判断 #1：严禁依赖常驻 daemon"],
  candidates: [
    {
      id: "cand-1",
      principal: "orche:v03",
      source: "wt/v03 · capture",
      kind: "决策约束",
      text: "零模型门禁合批使用事件防抖。",
      status: "pending",
    },
    {
      id: "cand-2",
      principal: "orche:ci",
      source: "wt/ci · capture",
      kind: "构建经验",
      text: "缓存键按工具链版本隔离。",
      status: "pending",
    },
  ],
  liveConnected,
});

test("default V2 UI ports report honest disconnected feedback and manage in-memory templates/candidates", async () => {
  const initialTemplates = createDefaultWorkTemplateSnapshot();
  const ports = createDefaultV3Ports({
    initialTemplates,
    initialMinds: { f1: sampleMind("f1") },
  });

  const loaded = await ports.templates.load();
  expect(loaded.roleCards).toHaveLength(4);
  expect(loaded.leafRoles).toHaveLength(12);
  expect(findForbiddenUiCopy(JSON.stringify(loaded))).toEqual([]);

  const saved = await ports.templates.save({ ...loaded, dirtyCount: 2 });
  expect(saved).toMatchObject({ ok: true, connected: false, persisted: false });
  expect(saved.message).toContain("未配置");
  expect((await ports.templates.load()).dirtyCount).toBe(0);

  for (const result of [
    await ports.mstarView.open({ factoryId: "f1", nodeId: "n1", label: "主线" }),
    await ports.mstarView.recordDecision({ factoryId: "f1", nodeId: "n1", decisionId: "d1", optionId: "opt1" }),
  ]) {
    expect(result).toMatchObject({ ok: false, connected: false, persisted: false });
  }

  const focusResult = await ports.herdr.focus({ factoryId: "f1", nodeId: "n1", address: "t3a1" });
  expect(focusResult).toMatchObject({ ok: false, connected: false, persisted: false });
  expect(focusResult.message).toContain("t3a1");

  const promoted = await ports.mindcore.review("f1", "cand-1", "promote");
  expect(promoted).toMatchObject({ ok: true, connected: false, persisted: false, snapshot: { rev: 19 } });
  expect(promoted.snapshot?.candidates.find((c) => c.id === "cand-1")?.status).toBe("promoted");

  const duplicate = await ports.mindcore.review("f1", "cand-1", "drop");
  expect(duplicate.ok).toBe(false);

  const absorbed = await ports.mindcore.absorbAll("f1");
  expect(absorbed).toMatchObject({ ok: true, persisted: false, snapshot: { rev: 20 } });
  expect(absorbed.snapshot?.candidates.every((c) => c.status === "promoted")).toBe(true);
});

test("default V2 ports reflect real hub.factoryMind availability for liveConnected", async () => {
  const fakeHub = hubOf({
    factoryMind: (id: string) => (id === "live-f" ? ({} as never) : null),
  });

  const ports = createDefaultV3Ports({
    hub: fakeHub,
    initialMinds: {
      "live-f": sampleMind("live-f", false),
      "cold-f": sampleMind("cold-f", true),
    },
  });

  const liveRes = await ports.mindcore.review("live-f", "cand-1", "drop");
  expect(liveRes).toMatchObject({ connected: true, snapshot: { liveConnected: true, rev: 18 } });

  const coldRes = await ports.mindcore.review("cold-f", "cand-1", "drop");
  expect(coldRes).toMatchObject({ connected: false, snapshot: { liveConnected: false } });
});

test("assistantName normalization and atomic persistence round-trip safely", async () => {
  expect(DEFAULT_ASSISTANT_NAME).toBe("小星");
  expect(MAX_ASSISTANT_NAME_LENGTH).toBe(12);
  expect(normalizeAssistantName("  星航  ")).toBe("星航");
  expect(normalizeAssistantName("   ")).toBeNull();
  expect(normalizeAssistantName("")).toBeNull();
  expect(normalizeAssistantName("一二三四五六七八九十甲乙丙丁")).toBe("一二三四五六七八九十甲乙");

  const memory = memoryIo();
  expect(await readAssistantName(ROOT, memory.io)).toBe("小星");
  expect(await writeAssistantName(ROOT, "  星澜  ", memory.io)).toBe(true);
  expect(memory.renames).toHaveLength(1);
  expect(memory.renames[0]?.to).toBe(META_PATH);
  expect(memory.renames[0]?.from.endsWith(".tmp")).toBe(true);
  expect(await readAssistantName(ROOT, memory.io)).toBe("星澜");

  expect(await writeAssistantName(ROOT, "   ", memory.io)).toBe(false);
  expect(await writeAssistantName(null, "新名", memory.io)).toBe(false);
  expect(await readAssistantName("relative", memory.io)).toBe("小星");

  memory.files.set(META_PATH, "{broken");
  expect(await readAssistantName(ROOT, memory.io)).toBe("小星");

  const failingWrite = memoryIo({ failWrite: true });
  expect(await writeAssistantName(ROOT, "阿星", failingWrite.io)).toBe(false);
  expect(failingWrite.unlinked()).toBe(1);

  const failingRename = memoryIo({ failRename: true });
  expect(await writeAssistantName(ROOT, "阿星", failingRename.io)).toBe(false);
  expect(failingRename.unlinked()).toBe(1);
});

test("role cards, 12 canonical leaf roles, engines, and routing rows match prototype", () => {
  expect(HARNESS_ENGINE_OPTIONS).toEqual(["OMP (oh-my-pi)", "Codex", "Claude Code", "DSH"]);
  expect(MODEL_OPTIONS_BY_ENGINE["Codex"]).toContain("gpt-5-codex");
  expect(TASK_ROUTING_ROWS).toEqual([
    { task: "小修", target: "专家" },
    { task: "标准功能", target: "研发 + 管理" },
    { task: "大型迭代", target: "研发 + 管理" },
    { task: "调研与审计", target: "管理" },
  ]);

  const cards = defaultRoleCards();
  expect(cards.map((c) => c.id)).toEqual(["foreman", "pm", "mgr", "drt"]);
  expect(findForbiddenUiCopy(cards.map((c) => `${c.title} ${c.note}`).join(" "))).toEqual([]);

  const roles = defaultLeafRoleOverrides();
  expect(roles).toHaveLength(12);
  expect(countLeafRoleOverrides(roles)).toBe(0);
  const patched = roles.map((item) =>
    item.role === "qc-specialist-2" ? { ...item, mode: "override" as const } : item,
  );
  expect(countLeafRoleOverrides(patched)).toBe(1);
});

test("projectFactoryClusters maps real workers and alarms honestly with zero fake metrics", () => {
  const workers: Record<string, readonly WorkerSnapshot[]> = {
    f1: [
      {
        address: "t3a1",
        name: "orche-main",
        state: "working",
        labels: { role: "orche", harness: "OMP (oh-my-pi)", model: "default-high", worktree: "wt/main" },
      },
      {
        address: "t3a2",
        name: "qc-sec",
        state: "blocked",
        labels: { role: "qc-specialist-2", parent: "t3a1", harness: "Codex", model: "gpt-5-codex" },
      },
      {
        address: "t3a3",
        name: "done-worker",
        state: "finished",
        labels: { role: "fullstack-dev", parent: "t3a1", harness: "OMP (oh-my-pi)", model: "default-high" },
      },
    ],
  };
  const conversations: Record<string, ConversationSnapshot> = {};
  const clusters = projectFactoryClusters({
    factories: [factory("f1", "mstar-factory"), factory("f2", "empty-factory")],
    conversations,
    alarms: [alarm("a1", "f1", "待确认变更", "2026-12-25T10:00:00.000Z")],
    workingFactoryIds: new Set(["f1"]),
    workersByFactory: workers,
    mindsByFactory: { f1: sampleMind("f1", true) },
    workerStartedAtMs: { t3a1: 1000 },
    nowMs: 66_000,
  });

  expect(clusters).toHaveLength(2);
  const main = clusters[0];
  expect(main).toMatchObject({
    featured: true,
    status: "blocked",
    activeWorkerCount: 2,
    pendingL2Count: 1,
    mind: { liveConnected: true },
    lanes: [{ orche: { elapsed: "01:05" } }],
  });
  expect(main?.lanes[0]?.workers[1]?.status).toBe("done");
  expect(main?.lanes).toHaveLength(1);
  expect(main?.lanes[0]?.workers[0]).toMatchObject({ hetero: true, elapsed: "—" });

  const empty = clusters[1];
  expect(empty).toMatchObject({
    lanes: [],
    repoLabel: "未挂载仓库",
    status: "done",
    mind: { liveConnected: false },
  });
});

test("projectL2Cards excludes global alarms, retains resolved session cards with honest sync fields, and enforces zero preselection", () => {
  const alarms = [
    alarm("a-global", null, "全局重启恢复未完成", "2026-12-25T13:00:00.000Z"),
    alarm("a-open", "f1", "CI 缓存键需要确认", "2026-12-25T10:00:00.000Z"),
    alarm("a-blocked", "f2", "触发越界目录写入阻塞", "2026-12-25T11:00:00.000Z"),
    alarm("a-acked", "f1", "已确认告警", "2026-12-25T12:00:00.000Z", "2026-12-25T12:01:00.000Z"),
    alarm("a-acked-resolved", "f1", "本会话已拍板告警", "2026-12-25T12:30:00.000Z", "2026-12-25T12:31:00.000Z"),
  ];
  const initial = projectL2Cards(alarms);
  expect(initial).toHaveLength(2);
  expect(initial.some((card) => card.id === "a-global")).toBe(false);
  expect(initial[0]?.id).toBe("a-blocked");
  expect(initial[0]?.tone).toBe("blocked");
  expect(initial[0]?.selectedOptionId).toBeNull();
  expect(initial[1]?.selectedOptionId).toBeNull();

  // Unknown selection ids are ignored instead of falling back to a default option.
  const invalidSelection = projectL2Cards(alarms, { "a-open": "nonexistent" });
  expect(invalidSelection[1]?.selectedOptionId).toBeNull();

  const chosen = projectL2Cards(
    alarms,
    { "a-open": "acknowledge" },
    {
      "a-blocked": { optionId: "hold-takeover", resolvedAt: "11:05", synced: true, syncNote: "已同步" },
      "a-acked-resolved": {
        optionId: "acknowledge",
        resolvedAt: "12:31",
        synced: false,
        syncNote: "仅保留在当前会话",
      },
    },
  );
  expect(chosen.some((card) => card.id === "a-global")).toBe(false);
  expect(chosen.some((card) => card.id === "a-acked")).toBe(false);

  expect(chosen.find((card) => card.id === "a-acked-resolved")).toMatchObject({
    resolvedOptionId: "acknowledge",
    resolvedAt: "12:31",
    synced: false,
    syncNote: "仅保留在当前会话",
  });
  expect(chosen.find((card) => card.id === "a-blocked")).toMatchObject({
    resolvedOptionId: "hold-takeover",
    resolvedAt: "11:05",
    synced: true,
    syncNote: "已同步",
  });
  expect(chosen.find((card) => card.id === "a-open")).toMatchObject({
    selectedOptionId: "acknowledge",
    resolvedOptionId: null,
    synced: false,
    syncNote: null,
  });
});

test("projectL2Cards keeps technical English reasons out of Layer 1 copy and records exact created ms", () => {
  const createdAt = "2026-12-26T14:32:05.123Z";
  const reason = "wake reclaim unproven: worktree running Foreman";
  const cards = projectL2Cards(
    [alarm("alarm-tech-1", "f1", reason, createdAt)],
    {},
    {},
    { f1: factory("f1", "一号项目") },
  );
  expect(cards).toHaveLength(1);
  const card = cards[0]!;
  expect(card).toMatchObject({
    title: "一号项目：有一件事等你拿主意",
    shortLabel: "有一件事等你拿主意",
    sortAtMs: Date.parse(createdAt),
    rawReason: reason,
  });
  const layer1Copy = [card.title, card.shortLabel, card.badge, card.action, card.risk, ...card.options.map((o) => `${o.label} ${o.detail}`)].join("\n");
  expect(layer1Copy).toContain("确认已知悉并继续观察");
  expect(layer1Copy).toContain("暂缓并等待人工接管处理");
  for (const banned of ["running", "worktree", "Foreman", reason]) {
    expect(layer1Copy).not.toContain(banned);
  }

  const blocked = projectL2Cards(
    [alarm("alarm-tech-2", "f1", "block: worktree running Foreman", createdAt)],
    {},
    {},
    { f1: factory("f1", "一号项目") },
  )[0]!;
  expect(blocked.shortLabel).toBe("卡住了，等你拿主意");
  expect(blocked.title).not.toContain("worktree");
});

test("projectContextSegments uses real handoffHeader when present and reports honestly when absent", () => {
  const header: HandoffHeaderRecord = {
    sessionKey: "factory:f1",
    revision: 4,
    headerText: "摘要：两条产线正常运行",
    bytes: 128,
    sourceSequence: 42,
    updatedAt: "2026-12-25T10:00:00.000Z",
  };
  const withHeader = projectContextSegments({
    handoffHeader: header,
    pendingL2Count: 2,
    pendingCandidateCount: 3,
    mindLabel: "factory:f1",
    mindRev: 18,
    cognitionCount: 2,
    assistantName: "星航",
  });
  expect(withHeader).toHaveLength(4);
  expect(withHeader[0].body).toContain("星航");
  expect(withHeader[1]).toMatchObject({ bytes: 128 });
  expect(withHeader[1].badge).toContain("rev 4");
  expect(withHeader[1].body).toContain("两条产线正常运行");

  const withoutHeader = projectContextSegments({
    handoffHeader: null,
    pendingL2Count: 0,
    pendingCandidateCount: 0,
  });
  expect(withoutHeader[1]).toMatchObject({ bytes: 0, badge: "尚未生成" });
  expect(withoutHeader[1].body).toContain("尚未生成交接头");
});

test("buildPetBubbleState syncs with assistantName and alarm tone", () => {
  const cards = projectL2Cards([
    alarm("a1", "f1", "触发阻塞需要裁定", "2026-12-25T10:00:00.000Z"),
  ]);
  const urgent = buildPetBubbleState({
    assistantName: "阿星",
    pendingL2Cards: cards,
    runningCount: 2,
  });
  expect(urgent).toMatchObject({ badgeCount: 1, badgeTone: "blocked", bubbleTone: "blocked" });
  expect(urgent.bubbleText).toContain("阿星");
  expect(urgent.captionText).toContain("阿星");

  const calm = buildPetBubbleState({ assistantName: "  ", pendingL2Cards: [], runningCount: 3 });
  expect(calm).toMatchObject({ badgeCount: 0, badgeTone: "zero", bubbleTone: "calm" });
  expect(calm.bubbleText).toContain("小星");
});

test("projectUnifiedL2Cards merges alarms and scene decisions by id with zero preselection and honest fields", () => {
  const alarms = [
    alarm("a-open", "f1", "触发越界目录写入阻塞", "2026-12-29T10:00:00.000Z"),
    alarm("a-only", "f1", "普通告警提醒", "2026-12-29T09:00:00.000Z"),
  ];
  const sceneDecisions: readonly SceneDecisionIR[] = [
    {
      id: "a-open",
      factoryId: "f1",
      title: "重复告警不应覆盖 alarm 卡",
      summary: "duplicate alarm projection",
      options: [{ id: "other", label: "不应出现的重复选项" }],
      createdMs: Date.parse("2026-12-29T10:00:00.000Z"),
      source: "alarm",
    },
    {
      id: "d-outbox",
      factoryId: "f1",
      actorId: "actor-orche",
      targetAlias: "pm-alpha",
      source: "outbox",
      title: "是否合并这批改动？",
      summary: "Orche 请求确认合并方案",
      options: [
        { id: "approve", label: "同意合并", impactSummary: "将创建合并提交" },
        { id: "reject", label: "驳回修改" },
      ],
      createdMs: Date.parse("2026-12-29T11:00:00.000Z"),
      key: "bundle-merge-1",
      revision: 3,
      bundleId: "bundle-123",
      prRef: "PR#9",
    },
    {
      id: "d-view",
      factoryId: "f1",
      source: "mstar_view",
      title: "确认视图发布窗口",
      summary: "mstar-view 待确认发布窗口",
      options: [{ id: "window-a", label: "窗口 A" }],
      createdMs: Date.parse("2026-12-29T10:30:00.000Z"),
    },
    {
      id: "d-dup-self",
      factoryId: "f1",
      source: "outbox",
      title: "第一条同 id 决策",
      summary: "first wins",
      options: [{ id: "ok", label: "好" }],
      createdMs: Date.parse("2026-12-29T08:00:00.000Z"),
    },
    {
      id: "d-dup-self",
      title: "第二条同 id 决策应去重",
      summary: "duplicate",
      options: [],
      createdMs: Date.parse("2026-12-29T08:01:00.000Z"),
    },
  ];
  const factoriesById = { f1: factory("f1", "一号项目") };

  const initial = projectUnifiedL2Cards(alarms, sceneDecisions, {}, {}, factoriesById);
  expect(initial.map((card) => card.id).sort()).toEqual(
    ["a-open", "a-only", "d-dup-self", "d-outbox", "d-view"].sort(),
  );
  for (const card of initial) {
    expect(card.selectedOptionId).toBeNull();
  }

  const alarmCard = initial.find((card) => card.id === "a-open")!;
  expect(alarmCard).toMatchObject({
    tone: "blocked",
    rawReason: "触发越界目录写入阻塞",
    source: "alarm",
  });
  expect(alarmCard.options.map((opt) => opt.id)).toEqual(["acknowledge", "hold-takeover"]);

  const outboxCard = initial.find((card) => card.id === "d-outbox")!;
  expect(outboxCard).toMatchObject({
    source: "outbox",
    targetAlias: "pm-alpha",
    factoryId: "f1",
    nodeId: "actor-orche",
    decisionKey: "bundle-merge-1",
    revision: 3,
  });
  expect(outboxCard.options).toEqual([
    { id: "approve", label: "同意合并", detail: "将创建合并提交" },
    { id: "reject", label: "驳回修改", detail: "" },
  ]);
  expect(outboxCard.bundle).toBe("bundle-123");
  expect("prRef" in outboxCard).toBe(false);

  const viewCard = initial.find((card) => card.id === "d-view")!;
  expect(viewCard).toMatchObject({ source: "mstar_view", title: "确认视图发布窗口" });
  expect(viewCard.targetAlias).toBeUndefined();
  expect("bundle" in viewCard).toBe(false);
  const selfDeduped = initial.find((card) => card.id === "d-dup-self")!;
  expect(selfDeduped.title).toBe("第一条同 id 决策");
  expect(selfDeduped.source).toBe("outbox");
  expect(selfDeduped.targetAlias).toBeUndefined();

  const invalid = projectUnifiedL2Cards(alarms, sceneDecisions, { "d-outbox": "not-an-option" });
  expect(invalid.find((card) => card.id === "d-outbox")?.selectedOptionId).toBeNull();

  const chosen = projectUnifiedL2Cards(
    alarms,
    sceneDecisions,
    { "d-outbox": "approve", "a-only": "acknowledge" },
    { "d-outbox": { optionId: "approve", resolvedAt: "11:05", synced: true } },
    factoriesById,
  );
  expect(chosen.find((card) => card.id === "d-outbox")).toMatchObject({
    selectedOptionId: "approve",
    resolvedOptionId: "approve",
    resolvedAt: "11:05",
    synced: true,
  });
  expect(chosen.find((card) => card.id === "a-only")?.selectedOptionId).toBe("acknowledge");
  expect(chosen.find((card) => card.id === "a-open")?.selectedOptionId).toBeNull();
});

test("scene-ir-contract stub preserves builder/event/cue behavior and passes v0.8 optional fields without fabrication", () => {
  const bareScene = buildFactorySceneIR({
    generatedAtMs: 1_735_000_000_000,
    machines: [],
    factories: [
      {
        id: "f1",
        name: "项目一",
        activeActorCount: 0,
        pendingDecisionCount: 0,
        takingOverCount: 0,
      },
    ],
    actors: [],
    decisions: [
      {
        id: "d1",
        title: "待确认",
        summary: "摘要",
        options: [],
        createdMs: 1_735_000_000_000,
      },
    ],
    memories: [
      {
        scope: "hub",
        label: "hub",
        rev: 1,
        rememberedCount: 0,
        pendingCount: 0,
        notes: [],
        candidates: [],
        liveConnected: false,
      },
    ],
  });
  expect("repos" in bareScene.factories[0]!).toBe(false);
  expect("harnessSummary" in bareScene.factories[0]!).toBe(false);
  expect("source" in bareScene.decisions[0]!).toBe(false);
  expect("mcpBinaryAvailable" in bareScene.memories[0]!).toBe(false);

  const machines: readonly SceneMachineIR[] = [];
  const richScene = buildFactorySceneIR({
    generatedAtMs: 1_735_000_001_000,
    machines,
    factories: [
      {
        id: "f1",
        name: "项目一",
        activeActorCount: 1,
        pendingDecisionCount: 1,
        takingOverCount: 0,
        repos: [{ repoHandle: "repo-a", displayName: "仓库 A", defaultBranch: "main", path: "/tmp/a" }],
        harnessSummary: {
          activeWorkflows: 2,
          pendingBundleCount: 1,
          pendingDecisionCount: 1,
          updatedAtMs: 1_735_000_000_500,
          source: "snapshot",
        },
      },
    ],
    actors: [],
    decisions: [
      {
        id: "d1",
        title: "待确认",
        summary: "摘要",
        options: [{ id: "ok", label: "确认" }],
        createdMs: 1_735_000_000_000,
        source: "outbox",
        targetAlias: "orche-a",
      },
    ],
    memories: [
      {
        scope: "hub",
        label: "hub",
        rev: 2,
        rememberedCount: 1,
        pendingCount: 0,
        notes: [],
        candidates: [],
        liveConnected: true,
        mcpBinaryAvailable: true,
        mcpCommandHint: "mstar-factory-mind --stdio",
      },
    ],
    exchanges: [],
    recentExchanges: [],
    collapsedShellCount: 3,
    hcLabelSyncEnabled: true,
  });
  expect(richScene.factories[0]?.repos?.[0]?.repoHandle).toBe("repo-a");
  expect(richScene.factories[0]?.harnessSummary?.source).toBe("snapshot");
  expect(richScene.decisions[0]).toMatchObject({ source: "outbox", targetAlias: "orche-a" });
  expect(richScene.memories[0]).toMatchObject({
    mcpBinaryAvailable: true,
    mcpCommandHint: "mstar-factory-mind --stdio",
  });
  expect(richScene.collapsedShellCount).toBe(3);
  expect(richScene.hcLabelSyncEnabled).toBe(true);

  const evt = toSceneEventIR({
    kind: "exchange_observed",
    occurredAtMs: 1_735_000_001_000,
    fromActorId: "a1",
    toActorId: "a2",
    exchangeKind: "task",
    protocol: "chief_route",
  });
  expect(evt.exchangeKind).toBe("task");
  expect(derivePetCueFromScene(richScene, [evt]).kind).toBe("needs_control");
});

test("formatElapsed, clampZoom and buildGateEventLines behave strictly", () => {
  for (const [start, end, expected] of [
    [0, 65_000, "01:05"],
    [0, 3_661_000, "01:01:01"],
    [5000, 1000, "00:00"],
    [Number.NaN, 1000, "00:00"],
  ] as const) {
    expect(formatElapsed(start, end)).toBe(expected);
  }

  for (const [raw, expected] of [
    [0.2, 0.5],
    [2.5, 1.5],
    [1.14, 1.1],
    [Number.NaN, 1],
  ] as const) {
    expect(clampZoom(raw)).toBe(expected);
  }

  const lines = buildGateEventLines(
    [
      { type: "foreman.worker", factoryId: "f1", address: "t3a1", state: "working", at: "12:00" },
      { type: "hub.outbox", seq: 7, cardId: "c7", tier: "L2", status: "queued", at: "12:01" },
      {
        type: "v2.consumer",
        name: "hcEvents",
        status: "active · events=4 filtered=2 fwd=1 modelCalls=0",
        at: "12:05",
      },
      {
        type: "v2.consumer",
        name: "outboxIngestor",
        status: "idle · scans=3 ingested=1 dup=0 quarantined=0",
        at: "12:06",
      },
    ],
    0,
  );
  expect(lines).toHaveLength(4);
  expect(lines.every((line) => line.zeroToken)).toBe(true);
  expect(lines[0]?.text).toContain("t3a1");
  expect(lines[1]?.text).toContain("L2");
  expect(lines[2]?.text).toContain("hcEvents active");
  expect(lines[3]?.text).toContain("outboxIngestor idle");
});

test("WorkTemplatesUiPort maps 1:1 to V2 CANONICAL_LEAF_ROLES, validates engines, and persists atomically", async () => {
  for (const [label, profile] of [
    ["OMP (oh-my-pi)", "omp"],
    ["Codex", "codex"],
    ["Claude Code", "claude"],
    ["DSH", "dsh"],
  ] as const) {
    expect(engineLabelToProfile(label)).toBe(profile);
    expect(profileToEngineLabel(profile)).toBe(label);
  }
  expect(engineLabelToProfile("nonexistent-engine")).toBeNull();

  const initial = createDefaultWorkTemplateSnapshot();
  expect(initial.leafRoles.map((item) => item.role).sort()).toEqual([...CANONICAL_LEAF_ROLES].sort());
  expect(initial.leafRoles.some((item) => item.role === "research" && item.zh === "调研")).toBe(true);

  const inheritedTemplate = toWorkTemplate(initial);
  expect(inheritedTemplate.leafRoleMode).toBe("inherit-plugin");
  expect(validateTemplateEngines(inheritedTemplate).ok).toBe(true);

  const overridden = {
    ...initial,
    roleCards: initial.roleCards.map((card) =>
      card.id === "pm" ? { ...card, harness: "Codex" } : card,
    ),
    leafRoles: initial.leafRoles.map((leaf) =>
      leaf.role === "research" ? { ...leaf, mode: "override" as const, harness: "DSH" } : leaf,
    ),
    dirtyCount: 2,
  };
  const overrideTemplate = toWorkTemplate(overridden);
  expect(overrideTemplate.leafRoleMode).toBe("override");
  expect(overrideTemplate.leafOverrides?.research).toBe("dsh");
  expect(validateTemplateEngines(overrideTemplate).ok).toBe(true);

  const memory = memoryIo();
  const ports = createDefaultV3Ports({
    dataDir: ROOT,
    templateIo: memory.io as WorkTemplateStorageIo,
    initialTemplates: initial,
  });

  // Invalid engine is rejected by V2 validateTemplateEngines without writing to disk.
  const invalidSave = await ports.templates.save({
    ...initial,
    roleCards: initial.roleCards.map((card) =>
      card.id === "pm" ? { ...card, harness: "bad-engine" } : card,
    ),
  });
  expect(invalidSave).toMatchObject({ ok: false, persisted: false });
  expect(memory.renames).toHaveLength(0);

  // Valid template writes atomically via temp file + rename and round-trips through load().
  const validSave = await ports.templates.save(overridden);
  expect(validSave).toMatchObject({ ok: true, connected: true, persisted: true });
  expect(memory.renames).toHaveLength(1);
  expect(memory.renames[0]?.from.endsWith(".tmp")).toBe(true);
  expect(memory.renames[0]?.to).toBe(`${ROOT}/work-templates.json`);

  const reloadedPorts = createDefaultV3Ports({
    dataDir: ROOT,
    templateIo: memory.io as WorkTemplateStorageIo,
    initialTemplates: initial,
  });
  const reloaded = await reloadedPorts.templates.load();
  expect(reloaded.dirtyCount).toBe(0);
  expect(reloaded.roleCards.find((card) => card.id === "pm")?.harness).toBe("Codex");
  expect(reloaded.leafRoles.find((leaf) => leaf.role === "research")).toMatchObject({
    mode: "override",
    harness: "DSH",
  });
  expect(findForbiddenUiCopy(JSON.stringify(reloaded))).toEqual([]);
});

test("MStarViewUiPort enforces humanConfirmed + owner_click + exact bundle on mstarViewBridge", async () => {
  const openCalls: { readonly deeplinkPath: string; readonly file?: string }[] = [];
  const decideCalls: unknown[] = [];
  const fakeHub = hubOf({
    mstarViewBridge: {
      async openNode(target: { readonly deeplinkPath: string; readonly file?: string }) {
        openCalls.push(target);
        return {
          ok: true as const,
          serverKey: "srv-1",
          origin: "http://127.0.0.1:4321",
          url: `http://127.0.0.1:4321${target.deeplinkPath}?token=tok`,
          reused: false,
        };
      },
      async decide(request: unknown) {
        decideCalls.push(request);
        return { ok: true as const, data: { recorded: true } };
      },
    },
  });

  const ports = createDefaultV3Ports({ hub: fakeHub });

  const opened = await ports.mstarView.open({
    factoryId: "f1",
    nodeId: "n1",
    label: "主线",
    file: "notes/plan.md",
  });
  expect(opened).toMatchObject({
    ok: true,
    connected: true,
    persisted: false,
    url: "http://127.0.0.1:4321/p/f1/n1?token=tok",
  });
  expect(opened.message).toContain("http://127.0.0.1:4321");
  expect(openCalls).toEqual([{ deeplinkPath: "/p/f1/n1", file: "notes/plan.md" }]);

  // Refused when humanConfirmed is missing/false, source is not owner_click, or bundle is missing/not exact.
  const baseRequest: Parameters<typeof ports.mstarView.recordDecision>[0] = {
    factoryId: "f1",
    nodeId: "n1",
    decisionId: "d1",
    optionId: "opt1",
    bundle: "bundle-exact-1",
    humanConfirmed: true,
    source: "owner_click",
  };
  const refusedRequests = [
    { ...baseRequest, humanConfirmed: false },
    { ...baseRequest, source: "agent_auto" as "owner_click" },
    { ...baseRequest, bundle: "bundle-*" },
    { ...baseRequest, bundle: undefined },
  ];
  for (const [index, request] of refusedRequests.entries()) {
    const refused = await ports.mstarView.recordDecision(request);
    expect(refused).toMatchObject({ ok: false, persisted: false });
    if (index === refusedRequests.length - 1) expect(refused.message).toContain("bundleId");
  }
  expect(decideCalls).toHaveLength(0);

  // Succeeds ONLY with humanConfirmed === true, source === "owner_click", and exact bundle.
  const ok = await ports.mstarView.recordDecision({
    factoryId: "f1",
    nodeId: "n1",
    decisionId: "d1",
    optionId: "approve",
    bundle: "bundle-exact-1",
    key: "k1",
    revision: 3,
    action: "approve",
    humanConfirmed: true,
    source: "owner_click",
  });
  expect(ok).toMatchObject({ ok: true, connected: true, persisted: true });
  expect(decideCalls).toHaveLength(1);
});

test("openUrl port opens only http/https on explicit call with honest failure reporting", async () => {
  const calls: string[] = [];
  const behavior = { mode: "ok" as "ok" | "unhandled" | "denied" | "throw" };
  const ports = createDefaultV3Ports({
    openUrl: async (url) => {
      calls.push(url);
      if (behavior.mode === "unhandled") return { opened: false };
      if (behavior.mode === "denied") {
        throw Object.assign(new Error("ERR_ACCESS_DENIED"), { code: "ERR_ACCESS_DENIED" });
      }
      if (behavior.mode === "throw") throw new Error("boom");
      return { opened: true };
    },
  });

  expect(ports.openUrl !== undefined).toBe(true);
  // Construction alone must never invoke the adapter.
  expect(calls).toEqual([]);

  for (const bad of ["javascript:alert(1)", "data:text/html,hi", "file:///etc/passwd", "ftp://x/y", "not a url"]) {
    const res = await ports.openUrl!.open(bad);
    expect(res).toMatchObject({ ok: false, connected: true });
    expect(res.message).toContain("http");
  }
  expect(calls).toEqual([]);

  for (const url of ["http://127.0.0.1:4321/view", "https://tailnet.example.ts.net/p/1"]) {
    expect(await ports.openUrl!.open(url)).toMatchObject({ ok: true, connected: true });
  }
  expect(calls).toEqual(["http://127.0.0.1:4321/view", "https://tailnet.example.ts.net/p/1"]);

  for (const [mode, message] of [
    ["unhandled", "未打开"],
    ["denied", "权限"],
    ["throw", "未打开"],
  ] as const) {
    behavior.mode = mode;
    const res = await ports.openUrl!.open(`https://example.com/${mode}`);
    expect(res.ok).toBe(false);
    expect(res.message).toContain(message);
  }
});

test("HerdrUiPort calls real herdrFocus via hub and factoryExec with honest error codes", async () => {
  const hubCalls: string[] = [];
  const execCalls: string[] = [];
  const codes = { current: "" };
  const fakeHub = hubOf({
    herdrFocus: async (address: string) => {
      hubCalls.push(address);
      if (codes.current) return { ok: false as const, code: codes.current as "HERDR_NOT_INSTALLED" };
      return { ok: true as const, value: { focused: true, address } };
    },
    factoryExec: {
      herdrFocus: async (address: string) => {
        execCalls.push(address);
        return { ok: true as const, value: { focused: true, address } };
      },
    },
  });

  const ports = createDefaultV3Ports({ hub: fakeHub });
  const focused = await ports.herdr.focus({ factoryId: "f1", nodeId: "n1", address: "t3a1" });
  expect(focused).toMatchObject({ ok: true, connected: true, persisted: true });
  expect(focused.message).toContain("已在 Herdr 中接管");
  expect(hubCalls).toEqual(["t3a1"]);
  expect(execCalls).toEqual([]);

  codes.current = "HERDR_NOT_INSTALLED";
  const notInstalled = await ports.herdr.focus({ factoryId: "f1", nodeId: "n1", address: "t3a2" });
  expect(notInstalled).toMatchObject({ ok: false, persisted: false });
  expect(notInstalled.message).toContain("尚未安装 Herdr");

  const execOnlyHub = hubOf({
    factoryExec: {
      herdrFocus: async (address: string) => {
        execCalls.push(address);
        return { ok: false as const, code: "HERDR_UNAVAILABLE" as const };
      },
    },
  });
  const execPorts = createDefaultV3Ports({ hub: execOnlyHub });
  const unavailable = await execPorts.herdr.focus({ factoryId: "f1", nodeId: "n1", address: "t3a3" });
  expect(unavailable).toMatchObject({ ok: false, persisted: false });
  expect(unavailable.message).toContain("Herdr 当前不可用");
  expect(execCalls).toEqual(["t3a3"]);

  const noAdapter = createDefaultV3Ports({
    hub: hubOf({ getWorker: async () => ({ ok: true }) }),
  });
  const notWired = await noAdapter.herdr.focus({ factoryId: "f1", nodeId: "n1", address: "t3a4" });
  expect(notWired).toMatchObject({ ok: false, connected: false, persisted: false });
  expect(notWired.message).toContain("尚未接入");
});

test("HcObservationUiPort maps hub and factoryExec observations and reports missing adapters", async () => {
  const detailAddresses: string[] = [];
  const hubWithMethods = hubOf({
    listAllHcTerminals: async () => ({
      ok: true as const,
      value: {
        machines: [{ name: "local", state: "online" }],
        terminals: [{ address: "t1", name: null, state: "working", where: "local" }],
      },
    }),
    getHcTerminalDetail: async (address: string) => {
      detailAddresses.push(address);
      return {
        ok: true as const,
        value: {
          address,
          created_ms: 1_700_000_000_123,
          finished_ms: null,
          status_ms: null,
          foreground: null,
          labels: {},
          keep: null,
          title: null,
        },
      };
    },
    listHerdrTemplates: async () => ({
      ok: true as const,
      value: { templates: [{ name: "review", content: "review prompt" }] },
    }),
  });

  const ports = createDefaultV3Ports({ hub: hubWithMethods });
  const listed = await ports.hcObservation!.listAllHcTerminals();
  expect(listed).toMatchObject({
    ok: true,
    machines: [{ name: "local", state: "online" }],
    terminals: [{ address: "t1", name: null, state: "working", where: "local" }],
  });
  const detail = await ports.hcObservation!.getHcTerminalDetail("t1");
  expect(detail).toMatchObject({ ok: true, createdMs: 1_700_000_000_123 });
  expect(detailAddresses).toEqual(["t1"]);
  const templates = await ports.hcObservation!.listHerdrTemplates();
  expect(templates).toMatchObject({
    ok: true,
    templates: [{ name: "review", content: "review prompt" }],
  });

  const execHub = hubOf({
    factoryExec: {
      listAllHcTerminals: async () => ({
        ok: true as const,
        value: { machines: [{ name: "mini", state: "ready" }], terminals: [] },
      }),
      getHcTerminalDetail: async () => ({
        ok: false as const,
        code: "WORKER_NOT_FOUND" as const,
      }),
    },
  });
  const execPorts = createDefaultV3Ports({ hub: execHub });
  const execList = await execPorts.hcObservation!.listAllHcTerminals();
  expect(execList).toMatchObject({ ok: true, machines: [{ name: "mini", state: "ready" }] });
  const execDetail = await execPorts.hcObservation!.getHcTerminalDetail("t-missing");
  expect(execDetail).toMatchObject({ ok: false, createdMs: null });
  expect(execDetail.message).toContain("WORKER_NOT_FOUND");
  expect((await execPorts.hcObservation!.listHerdrTemplates()).ok).toBe(false);

  const empty = createDefaultV3Ports();
  expect(await empty.hcObservation!.listAllHcTerminals()).toMatchObject({ ok: false, machines: [] });
  const emptyDetail = await empty.hcObservation!.getHcTerminalDetail("t1");
  expect(emptyDetail).toMatchObject({ ok: false, createdMs: null });
});

test("parseAliasMention extracts the first @alias directive and aliasRouteOutcomeKind maps rejections", () => {
  expect(parseAliasMention("  @MindCore 继续打包构建 ")).toEqual({
    alias: "mindcore",
    text: "@MindCore 继续打包构建",
  });
  expect(parseAliasMention("请让 @harness 只读核对")).toEqual({
    alias: "harness",
    text: "请让 @harness 只读核对",
  });
  expect(parseAliasMention("普通消息没有目标")).toBeNull();
  expect(parseAliasMention("@")).toBeNull();
  expect(parseAliasMention("邮箱 a@b.com")).toBeNull();
  expect(aliasRouteOutcomeKind("UNADOPTED_EXTERNAL")).toBe("unadopted");
  expect(aliasRouteOutcomeKind("TAKING_OVER")).toBe("taking_over");
  expect(aliasRouteOutcomeKind("AMBIGUOUS_ALIAS")).toBe("ambiguous");
  expect(aliasRouteOutcomeKind("UNKNOWN_ALIAS")).toBe("unknown");
  expect(aliasRouteOutcomeKind("WORKER_NOT_FOUND")).toBe("send_failed");
  expect(aliasRouteOutcomeKind("IO_FAILED")).toBe("send_failed");
  expect(aliasRouteOutcomeKind("WORKER_STATUS_MISMATCH")).toBe("send_failed");
});

test("mindcore review/absorbAll call live handle with exact args and persist snapshots", async () => {
  const reviews: unknown[] = [];
  const absorbs: unknown[] = [];
  let reviewResult: "ok" | "fail" | "throw" = "ok";
  const handle = {
    mindId: "mind-live",
    principalId: "principal-live",
    async review(request: unknown) {
      reviews.push(request);
      if (reviewResult === "throw") throw new Error("native boom");
      if (reviewResult === "fail") return { ok: false as const, code: "SCOPE_DENIED" as const, message: "denied" };
      return { ok: true as const, value: {} };
    },
    async absorb(request: unknown) {
      absorbs.push(request);
      return { ok: true as const, value: {} };
    },
  };
  const fakeHub = hubOf({
    factoryMind: (id: string) => (id === "f1" || id === "f2" ? handle : null),
  });

  const ports = createDefaultV3Ports({
    hub: fakeHub,
    initialMinds: { f1: sampleMind("f1"), f2: sampleMind("f2") },
  });

  const promoted = await ports.mindcore.review("f1", "cand-1", "promote");
  expect(reviews).toEqual([{ candidateId: "cand-1", decision: "promote" }]);
  expect(promoted).toMatchObject({ ok: true, connected: true, persisted: true, snapshot: { rev: 19 } });
  expect(promoted.snapshot?.candidates.find((c) => c.id === "cand-1")?.status).toBe("promoted");

  const dropped = await ports.mindcore.review("f1", "cand-2", "drop");
  expect(reviews[1]).toEqual({ candidateId: "cand-2", decision: "drop" });
  expect(dropped).toMatchObject({ persisted: true, snapshot: { rev: 19 } });
  expect(dropped.snapshot?.candidates.find((c) => c.id === "cand-2")?.status).toBe("dropped");

  reviewResult = "fail";
  const failed = await ports.mindcore.review("f2", "cand-1", "promote");
  expect(failed).toMatchObject({ ok: false, persisted: false });
  expect(failed.snapshot?.candidates[0]?.status).toBe("pending");

  reviewResult = "throw";
  const thrown = await ports.mindcore.review("f2", "cand-1", "promote");
  expect(thrown).toMatchObject({ ok: false, persisted: false });

  const absorbed = await ports.mindcore.absorbAll("f1");
  expect(absorbs).toEqual([{ candidateIds: [] }]);
  expect(absorbed).toMatchObject({ ok: true, persisted: true });

  const freshAbsorb = createDefaultV3Ports({ hub: fakeHub, initialMinds: { f1: sampleMind("f1") } });
  absorbs.length = 0;
  const allAbsorbed = await freshAbsorb.mindcore.absorbAll("f1");
  expect(absorbs).toEqual([{ candidateIds: ["cand-1", "cand-2"] }]);
  expect(allAbsorbed).toMatchObject({ persisted: true, snapshot: { rev: 20 } });
  expect(allAbsorbed.snapshot?.candidates.every((c) => c.status === "promoted")).toBe(true);
});

test("mindcore adoptPreview is read-only and adopt writes to the target handle honestly", async () => {
  const srcWrites: string[] = [];
  const adoptCalls: unknown[] = [];
  const srcHandle = {
    mindId: "mind-src",
    principalId: "principal-src",
    async listProfileRecords() {
      return {
        ok: true as const,
        value: [{ recordId: "r1", content: "偏好内容", kind: "preference" }],
      };
    },
    async knowledgeListPage() {
      return {
        ok: true as const,
        value: { entries: [{ entryId: "e1", content: "经验条目" }], nextCursor: null },
      };
    },
    async review() {
      srcWrites.push("review");
      return { ok: true as const, value: {} };
    },
    async absorb() {
      srcWrites.push("absorb");
      return { ok: true as const, value: {} };
    },
  };
  const dstHandle = {
    mindId: "mind-dst",
    principalId: "principal-dst",
    async adopt(request: unknown) {
      adoptCalls.push(request);
      return { ok: true as const, value: {} };
    },
  };
  const fakeHub = hubOf({
    factoryMind: (id: string) => (id === "src" ? srcHandle : id === "dst" ? dstHandle : null),
  });

  const ports = createDefaultV3Ports({ hub: fakeHub });
  const preview = await ports.mindcore.adoptPreview!("dst", "src");
  expect(preview).toMatchObject({
    ok: true,
    persisted: false,
    preview: {
      sourceMindId: "mind-src",
      records: [
        { id: "r1", kind: "record", text: "偏好内容" },
        { id: "e1", kind: "entry", text: "经验条目" },
      ],
    },
  });
  expect(srcWrites).toEqual([]);

  const missingSrc = await ports.mindcore.adoptPreview!("dst", "nowhere");
  expect(missingSrc.ok).toBe(false);
  expect(missingSrc.preview === undefined).toBe(true);

  expect(await ports.mindcore.adopt!("dst", "mind-src", { recordId: "r1" })).toMatchObject({
    ok: true,
    persisted: true,
  });
  expect(await ports.mindcore.adopt!("dst", "mind-src", { entryId: "e1" })).toMatchObject({
    ok: true,
  });
  expect(adoptCalls).toEqual([
    { sourceMindId: "mind-src", recordId: "r1" },
    { sourceMindId: "mind-src", entryId: "e1" },
  ]);

  const missingDst = await ports.mindcore.adopt!("nowhere", "mind-src", { recordId: "r1" });
  expect(missingDst).toMatchObject({ ok: false, persisted: false });
});

test("projectFactoryClusters projects workerDetailsByAddress and preserves fallback without details", () => {
  const workers: Record<string, readonly WorkerSnapshot[]> = {
    f1: [
      {
        address: "t3a1",
        name: "orche-main",
        state: "working",
        labels: { role: "orche", harness: "OMP (oh-my-pi)" },
      },
      {
        address: "t3a2",
        name: "worker-detail",
        state: "working",
        labels: { role: "fullstack-dev", parent: "t3a1", harness: "Codex" },
      },
      {
        address: "t3a3",
        name: "worker-nan",
        state: "working",
        labels: { role: "qc-specialist-2", parent: "t3a1" },
      },
    ],
  };
  const base = {
    factories: [factory("f1", "mstar-factory")],
    conversations: {} as Record<string, ConversationSnapshot>,
    alarms: [],
    workingFactoryIds: new Set(["f1"]),
    workersByFactory: workers,
    workerStartedAtMs: { t3a1: 1000, t3a3: 3000 },
    nowMs: 66_000,
  };

  const withDetails = projectFactoryClusters({
    ...base,
    workerDetailsByAddress: {
      t3a1: {
        createdMs: 2000,
        files: ["src/console-state-ports.ts"],
        snippet: "const ports = createDefaultV3Ports();",
        diff: "+const ports = createDefaultV3Ports();",
        hasMStarView: true,
        previewUrl: "http://127.0.0.1:4321/preview",
      },
      t3a3: { createdMs: Number.NaN, hasMStarView: false },
    },
  })[0]!;
  const orche = withDetails.lanes[0]?.orche;
  expect(orche).toMatchObject({
    elapsed: "01:04",
    createdMs: 2000,
    files: ["src/console-state-ports.ts"],
    snippet: "const ports = createDefaultV3Ports();",
    diff: "+const ports = createDefaultV3Ports();",
    hasMStarView: true,
    previewUrl: "http://127.0.0.1:4321/preview",
  });

  expect(withDetails.lanes[0]?.workers.find((w) => w.addr === "t3a2")).toMatchObject({
    elapsed: "—",
    createdMs: null,
    files: [],
    snippet: "",
    diff: "",
    hasMStarView: false,
  });
  expect(withDetails.lanes[0]?.workers.find((w) => w.addr === "t3a3")).toMatchObject({
    elapsed: "—",
    createdMs: null,
  });

  const withoutDetails = projectFactoryClusters(base)[0]!;
  expect(withoutDetails.lanes[0]?.orche).toMatchObject({
    elapsed: "01:05",
    createdMs: 1000,
    files: [],
    snippet: "",
    diff: "",
    hasMStarView: false,
  });
  expect(withoutDetails.lanes[0]?.workers[0]?.createdMs).toBeNull();
});

test("projectUnifiedL2Cards propagates targetActorId and explicit delivery feedback without fabricating extra fields", () => {
  const alarms = [alarm("a-1", "f1", "模型请求超时", "2026-12-29T10:00:00.000Z")];
  const decisions: readonly SceneDecisionIR[] = [
    {
      id: "d-1",
      factoryId: "f1",
      actorId: "actor-ops",
      targetAlias: "@ops-lead",
      source: "outbox",
      title: "确认发布窗口",
      summary: "是否现在发布",
      options: [{ id: "go", label: "发布" }],
      createdMs: Date.parse("2026-12-29T11:00:00.000Z"),
    },
  ];
  const bare = projectUnifiedL2Cards(alarms, decisions);
  expect("deliveryFeedback" in bare[0]!).toBe(false);
  expect(bare.find((c) => c.id === "d-1")).toMatchObject({ targetActorId: "actor-ops", target: "@ops-lead" });

  const withFeedback = projectUnifiedL2Cards(alarms, decisions, {}, {}, {}, {
    "d-1": { state: "deferred", text: "已落账（对方接管中或未认领，暂缓发送）", retryable: true, optionId: "go" },
    "a-1": { state: "failed", text: "发送失败可重试", retryable: true, optionId: "acknowledge" },
  });
  expect(withFeedback.find((c) => c.id === "d-1")?.deliveryFeedback?.state).toBe("deferred");
  expect(withFeedback.find((c) => c.id === "a-1")?.deliveryFeedback?.state).toBe("failed");
});

test("l2FeedbackFromAcknowledgeResult maps the three honest states and never fakes delivery", () => {
  const delivered = l2FeedbackFromAcknowledgeResult(
    { ok: true, acknowledged: true, deliveredToOrche: true, deliveryCode: "OK" },
    "approve",
    "@ops-lead",
  );
  expect(delivered).toMatchObject({ state: "delivered", text: "已送达 @ops-lead", retryable: false, optionId: "approve" });

  expect(delivered.warning).toBeUndefined();

  const deliveredWithViewFailure = l2FeedbackFromAcknowledgeResult(
    { ok: false, acknowledged: true, deliveredToOrche: true, deliveryCode: "MSTAR_VIEW_DECIDE_FAILED" },
    "approve",
    "@ops-lead",
  );
  expect(deliveredWithViewFailure).toMatchObject({
    state: "delivered",
    text: "已送达 @ops-lead",
    retryable: false,
    optionId: "approve",
    code: "MSTAR_VIEW_DECIDE_FAILED",
  });
  expect(deliveredWithViewFailure.warning).toContain("MStar View");
  expect(deliveredWithViewFailure.warning).toContain("回写未成功");
  expect(deliveredWithViewFailure.text).not.toContain("暂缓");
  expect(findForbiddenUiCopy(deliveredWithViewFailure.warning ?? "")).toEqual([]);

  const deferred = l2FeedbackFromAcknowledgeResult(
    { ok: true, acknowledged: true, deliveredToOrche: false, deliveryCode: "TAKING_OVER" },
    "approve",
    "ops-lead",
  );
  expect(deferred).toMatchObject({
    state: "deferred",
    text: "已落账（对方接管中或未认领，暂缓发送）",
    retryable: true,
    code: "TAKING_OVER",
  });
  expect(deferred.warning).toBeUndefined();

  for (const failedResult of [
    { ok: false, acknowledged: false, deliveredToOrche: false },
    { ok: true, acknowledged: false, deliveredToOrche: true },
    { ok: true, acknowledged: true, deliveredToOrche: false },
  ]) {
    const mapped = l2FeedbackFromAcknowledgeResult(failedResult, "approve");
    if (failedResult.acknowledged) {
      expect(mapped.state).toBe("deferred");
    } else {
      expect(mapped).toMatchObject({ state: "failed", text: "发送失败可重试", retryable: true });
    }
    expect(findForbiddenUiCopy(mapped.text)).toEqual([]);
  }
});

test("formatDispatchReceipt distinguishes verified delivery, admission, interception and failure", () => {
  const verified = formatDispatchReceipt({ sent: true, started: true, status: "working", turn: 1 });
  expect(verified.kind).toBe("success");

  const templateMiss = formatDispatchReceipt({ first_message: { sent: false } }, true);
  expect(templateMiss.kind).toBe("failed");

  const rawIgnoresFirstMessage = formatDispatchReceipt(
    { first_message: { sent: true }, sent: false, started: false },
    false,
  );
  expect(rawIgnoresFirstMessage.kind).toBe("failed");

  const admitted = formatDispatchReceipt({ status: "admitted" });
  expect(admitted.kind).toBe("pending");
  expect(admitted.text).toContain("不代表已送达");

  expect(formatDispatchReceipt({ status: "refused", reason: "latched" }).kind).toBe("blocked");
  expect(formatDispatchReceipt({ ok: false, code: "TAKING_OVER" })).toMatchObject({ kind: "blocked" });
  expect(formatDispatchReceipt({ ok: false, code: "UNADOPTED_EXTERNAL" })).toMatchObject({ kind: "blocked" });
  expect(formatDispatchReceipt({ ok: false, code: "IO_FAILED" }).kind).toBe("failed");

  const launchedOnly = formatDispatchReceipt({ ok: true, dispatched: true, workerAddress: "local/hc-1" });
  expect(launchedOnly.kind).toBe("pending");
  expect(formatDispatchReceipt({ ok: true, dispatched: false }).kind).toBe("blocked");

  for (const receipt of [verified, templateMiss, rawIgnoresFirstMessage, admitted, launchedOnly]) {
    expect(findForbiddenUiCopy(`${receipt.title}\n${receipt.text}`)).toEqual([]);
    expect(receipt.text).not.toContain("已收到，正在安排");
  }
});

test("buildChiefQuickReply answers with real IR/alarm/L2 facts and stays honest when data is missing", () => {
  const ir = {
    schemaVersion: 1,
    generatedAtMs: 1_735_193_000_000,
    machines: [
      { id: "m1", ownerLabel: "本机", rawName: "local", kind: "local", status: "connected" },
      { id: "m2", ownerLabel: "云端", rawName: "vps", kind: "lan", status: "offline" },
    ],
    factories: [
      {
        id: "f1",
        name: "前端项目",
        activeActorCount: 1,
        pendingDecisionCount: 1,
        takingOverCount: 0,
        repos: [
          { repoHandle: "r1", displayName: "core-app", defaultBranch: "main" },
          { repoHandle: "r2", displayName: "ui-app", defaultBranch: "main" },
        ],
      },
      { id: "f2", name: "文档项目", activeActorCount: 0, pendingDecisionCount: 1, takingOverCount: 0 },
    ],
    actors: [
      {
        id: "a1", address: "m1/hc-1", machineId: "m1", factoryId: "f1", kind: "managed_orche", role: "orche",
        title: "工头一", statusSummary: "正在推进", state: "working", takingOver: false,
        createdMs: null, updatedMs: null, hasMStarView: false, alias: "lead-a", prRef: "#42",
      },
      {
        id: "a2", address: "m2/hc-2", machineId: "m2", factoryId: "f2", kind: "managed_orche", role: "orche",
        title: "工头二", statusSummary: "接管中", state: "taking_over", takingOver: true,
        createdMs: null, updatedMs: null, hasMStarView: false, alias: "ops-b",
      },
    ],
    decisions: [],
    memories: [],
    exchanges: [],
    summary: {
      activeFactories: 2, runningActors: 1, externalActors: 0, pendingDecisions: 2,
      takingOverActors: 1, blockedActors: 0, filteredNoiseCount: 0,
    },
  } as const;
  const cards = projectUnifiedL2Cards(
    [
      alarm("al-open", "f1", "模型请求超时", "2026-12-29T10:00:00.000Z"),
      alarm("al-acked", "f1", "已处理告警", "2026-12-29T09:00:00.000Z", "2026-12-29T09:30:00.000Z"),
    ],
    [
      {
        id: "d-1", factoryId: "f1", targetAlias: "lead-a", source: "outbox",
        title: "是否发布 1.2 版", summary: "请拍板", options: [{ id: "yes", label: "立即发布" }],
        createdMs: Date.parse("2026-12-29T11:00:00.000Z"),
      },
    ],
  ).filter((card) => card.resolvedOptionId === null) as L2DecisionCardItem[];

  const statusReply = buildChiefQuickReply("status", {
    pendingCards: cards,
    alarms: [
      alarm("al-open", "f1", "模型请求超时", "2026-12-29T10:00:00.000Z"),
      alarm("al-acked", "f1", "已处理告警", "2026-12-29T09:00:00.000Z", "2026-12-29T09:30:00.000Z"),
    ],
    ir,
  });
  expect(statusReply).toContain("共 2 个项目");
  expect(statusReply).toContain("2 个目录（core-app、ui-app）");
  expect(statusReply).toContain("待拍板：当前 2 件待拍板事项");
  expect(statusReply).toContain("未确认告警：1 条");
  expect(statusReply).toContain("1/2 台在线");
  expect(statusReply).toContain("@lead-a");
  expect(statusReply).toContain("#42");
  expect(statusReply).toContain("你正在接管");
  expect(findForbiddenUiCopy(statusReply)).toEqual([]);

  const decisionsReply = buildChiefQuickReply("decisions", { pendingCards: cards, alarms: [], ir });
  expect(decisionsReply).toContain("当前共有 2 件待拍板事项");
  expect(decisionsReply).toContain("是否发布 1.2 版");
  expect(decisionsReply).toContain("立即发布");

  const emptyIr = { ...ir, machines: [], factories: [], actors: [] };
  const emptyDecisions = buildChiefQuickReply("decisions", { pendingCards: [], alarms: [], ir: emptyIr });
  expect(emptyDecisions).toContain("当前待拍板事项为 0 件");
  const emptyStatus = buildChiefQuickReply("status", { pendingCards: [], alarms: [], ir: emptyIr });
  expect(emptyStatus).toContain("暂未获取到已登记项目");
  expect(emptyStatus).toContain("未获取到机器在线信息");
  expect(emptyStatus).toContain("当前没有活跃工头记录");
  expect(findForbiddenUiCopy(emptyStatus)).toEqual([]);
});
