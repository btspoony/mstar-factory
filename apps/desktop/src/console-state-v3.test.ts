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
  type MindcoreNodeSnapshot,
  type WorkTemplateStorageIo,
} from "./console-state-ports";
import { CANONICAL_LEAF_ROLES, validateTemplateEngines } from "./work-templates";
import { isTerminalWorkerState } from "./console-state";
import {
  DEFAULT_ASSISTANT_NAME,
  HARNESS_ENGINE_OPTIONS,
  MAX_ASSISTANT_NAME_LENGTH,
  MODEL_OPTIONS_BY_ENGINE,
  TASK_ROUTING_ROWS,
  buildGateEventLines,
  buildPetBubbleState,
  clampZoom,
  countLeafRoleOverrides,
  createDefaultWorkTemplateSnapshot,
  defaultLeafRoleOverrides,
  defaultRoleCards,
  findForbiddenUiCopy,
  formatElapsed,
  normalizeAssistantName,
  projectContextSegments,
  projectFactoryClusters,
  projectL2Cards,
  readAssistantName,
  writeAssistantName,
  type AssistantMetaIo,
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
  expect(saved.ok).toBe(true);
  expect(saved.connected).toBe(false);
  expect(saved.persisted).toBe(false);
  expect(saved.message).toContain("未配置");
  expect((await ports.templates.load()).dirtyCount).toBe(0);

  const openResult = await ports.mstarView.open({ factoryId: "f1", nodeId: "n1", label: "主线" });
  expect(openResult.ok).toBe(false);
  expect(openResult.connected).toBe(false);
  expect(openResult.persisted).toBe(false);

  const decideResult = await ports.mstarView.recordDecision({
    factoryId: "f1",
    nodeId: "n1",
    decisionId: "d1",
    optionId: "opt1",
  });
  expect(decideResult.ok).toBe(false);
  expect(decideResult.connected).toBe(false);
  expect(decideResult.persisted).toBe(false);

  const focusResult = await ports.herdr.focus({ factoryId: "f1", nodeId: "n1", address: "t3a1" });
  expect(focusResult.ok).toBe(false);
  expect(focusResult.connected).toBe(false);
  expect(focusResult.persisted).toBe(false);
  expect(focusResult.message).toContain("t3a1");

  const promoted = await ports.mindcore.review("f1", "cand-1", "promote");
  expect(promoted.ok).toBe(true);
  expect(promoted.connected).toBe(false);
  expect(promoted.persisted).toBe(false);
  expect(promoted.snapshot?.rev).toBe(19);
  expect(promoted.snapshot?.candidates.find((c) => c.id === "cand-1")?.status).toBe("promoted");

  const duplicate = await ports.mindcore.review("f1", "cand-1", "drop");
  expect(duplicate.ok).toBe(false);

  const absorbed = await ports.mindcore.absorbAll("f1");
  expect(absorbed.ok).toBe(true);
  expect(absorbed.persisted).toBe(false);
  expect(absorbed.snapshot?.rev).toBe(20);
  expect(absorbed.snapshot?.candidates.every((c) => c.status === "promoted")).toBe(true);
});

test("default V2 ports reflect real hub.factoryMind availability for liveConnected", async () => {
  const fakeHub = {
    factoryMind: (id: string) => (id === "live-f" ? ({} as never) : null),
  } as unknown as Parameters<typeof createDefaultV3Ports>[0] extends { hub?: infer H } ? H : never;

  const ports = createDefaultV3Ports({
    hub: fakeHub,
    initialMinds: {
      "live-f": sampleMind("live-f", false),
      "cold-f": sampleMind("cold-f", true),
    },
  });

  const liveRes = await ports.mindcore.review("live-f", "cand-1", "drop");
  expect(liveRes.connected).toBe(true);
  expect(liveRes.snapshot?.liveConnected).toBe(true);
  expect(liveRes.snapshot?.rev).toBe(18);

  const coldRes = await ports.mindcore.review("cold-f", "cand-1", "drop");
  expect(coldRes.connected).toBe(false);
  expect(coldRes.snapshot?.liveConnected).toBe(false);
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
  expect(main?.featured).toBe(true);
  expect(main?.status).toBe("blocked");
  expect(main?.activeWorkerCount).toBe(2);
  expect(main?.lanes[0]?.workers[1]?.status).toBe("done");
  expect(main?.pendingL2Count).toBe(1);
  expect(main?.mind.liveConnected).toBe(true);
  expect(main?.lanes).toHaveLength(1);
  expect(main?.lanes[0]?.orche.elapsed).toBe("01:05");
  expect(main?.lanes[0]?.workers[0]?.hetero).toBe(true);
  expect(main?.lanes[0]?.workers[0]?.elapsed).toBe("—");

  const empty = clusters[1];
  expect(empty?.lanes).toHaveLength(0);
  expect(empty?.repoLabel).toBe("未挂载仓库");
  expect(empty?.status).toBe("done");
  expect(empty?.mind.liveConnected).toBe(false);

  expect(isTerminalWorkerState("finished")).toBe(true);
  expect(isTerminalWorkerState("exited")).toBe(true);
  expect(isTerminalWorkerState("closed")).toBe(true);
  expect(isTerminalWorkerState("done")).toBe(false);
  expect(isTerminalWorkerState("working")).toBe(false);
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

  const sessionResolved = chosen.find((card) => card.id === "a-acked-resolved");
  expect(sessionResolved?.resolvedOptionId).toBe("acknowledge");
  expect(sessionResolved?.resolvedAt).toBe("12:31");
  expect(sessionResolved?.synced).toBe(false);
  expect(sessionResolved?.syncNote).toBe("仅保留在当前会话");

  const syncedCard = chosen.find((card) => card.id === "a-blocked");
  expect(syncedCard?.resolvedOptionId).toBe("hold-takeover");
  expect(syncedCard?.resolvedAt).toBe("11:05");
  expect(syncedCard?.synced).toBe(true);
  expect(syncedCard?.syncNote).toBe("已同步");

  const openCard = chosen.find((card) => card.id === "a-open");
  expect(openCard?.selectedOptionId).toBe("acknowledge");
  expect(openCard?.resolvedOptionId).toBeNull();
  expect(openCard?.synced).toBe(false);
  expect(openCard?.syncNote).toBeNull();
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
  expect(card.title).toBe("一号项目：有一件事等你拿主意");
  expect(card.shortLabel).toBe("有一件事等你拿主意");
  expect(card.sortAtMs).toBe(Date.parse(createdAt));
  expect(card.rawReason).toBe(reason);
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
  expect(withHeader[1].bytes).toBe(128);
  expect(withHeader[1].badge).toContain("rev 4");
  expect(withHeader[1].body).toContain("两条产线正常运行");

  const withoutHeader = projectContextSegments({
    handoffHeader: null,
    pendingL2Count: 0,
    pendingCandidateCount: 0,
  });
  expect(withoutHeader[1].bytes).toBe(0);
  expect(withoutHeader[1].badge).toBe("尚未生成");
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
  expect(urgent.badgeCount).toBe(1);
  expect(urgent.badgeTone).toBe("blocked");
  expect(urgent.bubbleTone).toBe("blocked");
  expect(urgent.bubbleText).toContain("阿星");
  expect(urgent.captionText).toContain("阿星");

  const calm = buildPetBubbleState({
    assistantName: "  ",
    pendingL2Cards: [],
    runningCount: 3,
  });
  expect(calm.badgeCount).toBe(0);
  expect(calm.badgeTone).toBe("zero");
  expect(calm.bubbleTone).toBe("calm");
  expect(calm.bubbleText).toContain("小星");
});

test("formatElapsed, clampZoom, buildGateEventLines, and findForbiddenUiCopy behave strictly", () => {
  expect(formatElapsed(0, 65_000)).toBe("01:05");
  expect(formatElapsed(0, 3_661_000)).toBe("01:01:01");
  expect(formatElapsed(5000, 1000)).toBe("00:00");
  expect(formatElapsed(Number.NaN, 1000)).toBe("00:00");

  expect(clampZoom(0.2)).toBe(0.5);
  expect(clampZoom(2.5)).toBe(1.5);
  expect(clampZoom(1.14)).toBe(1.1);
  expect(clampZoom(Number.NaN)).toBe(1);

  const lines = buildGateEventLines(
    [
      { type: "foreman.worker", factoryId: "f1", address: "t3a1", state: "working", at: "12:00" },
      { type: "hub.outbox", seq: 7, cardId: "c7", tier: "L2", status: "queued", at: "12:01" },
    ],
    0,
  );
  expect(lines).toHaveLength(2);
  expect(lines[0]?.zeroToken).toBe(true);
  expect(lines[0]?.text).toContain("t3a1");
  expect(lines[1]?.text).toContain("L2");

  expect(findForbiddenUiCopy("一切正常，小星待命中")).toEqual([]);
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
});

test("WorkTemplatesUiPort maps 1:1 to V2 CANONICAL_LEAF_ROLES, validates engines, and persists atomically", async () => {
  expect(engineLabelToProfile("OMP (oh-my-pi)")).toBe("omp");
  expect(engineLabelToProfile("Codex")).toBe("codex");
  expect(engineLabelToProfile("Claude Code")).toBe("claude");
  expect(engineLabelToProfile("DSH")).toBe("dsh");
  expect(engineLabelToProfile("nonexistent-engine")).toBeNull();
  expect(profileToEngineLabel("omp")).toBe("OMP (oh-my-pi)");
  expect(profileToEngineLabel("codex")).toBe("Codex");
  expect(profileToEngineLabel("claude")).toBe("Claude Code");
  expect(profileToEngineLabel("dsh")).toBe("DSH");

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
  expect(invalidSave.ok).toBe(false);
  expect(invalidSave.persisted).toBe(false);
  expect(memory.renames).toHaveLength(0);

  // Valid template writes atomically via temp file + rename and round-trips through load().
  const validSave = await ports.templates.save(overridden);
  expect(validSave.ok).toBe(true);
  expect(validSave.connected).toBe(true);
  expect(validSave.persisted).toBe(true);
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
  const fakeHub = {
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
  } as unknown as Parameters<typeof createDefaultV3Ports>[0] extends { hub?: infer H } ? H : never;

  const ports = createDefaultV3Ports({ hub: fakeHub });

  const opened = await ports.mstarView.open({
    factoryId: "f1",
    nodeId: "n1",
    label: "主线",
    file: "notes/plan.md",
  });
  expect(opened.ok).toBe(true);
  expect(opened.connected).toBe(true);
  expect(opened.persisted).toBe(false);
  expect(opened.url).toBe("http://127.0.0.1:4321/p/f1/n1?token=tok");
  expect(opened.message).toContain("http://127.0.0.1:4321");
  expect(openCalls).toEqual([{ deeplinkPath: "/p/f1/n1", file: "notes/plan.md" }]);

  // Refused when humanConfirmed is missing/false.
  const noHuman = await ports.mstarView.recordDecision({
    factoryId: "f1",
    nodeId: "n1",
    decisionId: "d1",
    optionId: "opt1",
    bundle: "bundle-exact-1",
    humanConfirmed: false,
    source: "owner_click",
  });
  expect(noHuman.ok).toBe(false);
  expect(noHuman.persisted).toBe(false);
  expect(decideCalls).toHaveLength(0);

  // Refused when source is not owner_click.
  const wrongSource = await ports.mstarView.recordDecision({
    factoryId: "f1",
    nodeId: "n1",
    decisionId: "d1",
    optionId: "opt1",
    bundle: "bundle-exact-1",
    humanConfirmed: true,
    source: "agent_auto" as "owner_click",
  });
  expect(wrongSource.ok).toBe(false);
  expect(wrongSource.persisted).toBe(false);
  expect(decideCalls).toHaveLength(0);

  // Refused when bundle is missing or contains a wildcard.
  const wildcard = await ports.mstarView.recordDecision({
    factoryId: "f1",
    nodeId: "n1",
    decisionId: "d1",
    optionId: "opt1",
    bundle: "bundle-*",
    humanConfirmed: true,
    source: "owner_click",
  });
  expect(wildcard.ok).toBe(false);
  expect(wildcard.persisted).toBe(false);
  expect(decideCalls).toHaveLength(0);

  const missingBundle = await ports.mstarView.recordDecision({
    factoryId: "f1",
    nodeId: "n1",
    decisionId: "d1",
    optionId: "opt1",
    humanConfirmed: true,
    source: "owner_click",
  });
  expect(missingBundle.ok).toBe(false);
  expect(missingBundle.persisted).toBe(false);
  expect(missingBundle.message).toContain("bundleId");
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
  expect(ok.ok).toBe(true);
  expect(ok.connected).toBe(true);
  expect(ok.persisted).toBe(true);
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
    expect(res.ok).toBe(false);
    expect(res.connected).toBe(true);
    expect(res.message).toContain("http");
  }
  expect(calls).toEqual([]);

  const httpRes = await ports.openUrl!.open("http://127.0.0.1:4321/view");
  expect(httpRes.ok).toBe(true);
  expect(httpRes.connected).toBe(true);
  const httpsRes = await ports.openUrl!.open("https://tailnet.example.ts.net/p/1");
  expect(httpsRes.ok).toBe(true);
  expect(calls).toEqual(["http://127.0.0.1:4321/view", "https://tailnet.example.ts.net/p/1"]);

  behavior.mode = "unhandled";
  const unhandled = await ports.openUrl!.open("https://example.com/unhandled");
  expect(unhandled.ok).toBe(false);
  expect(unhandled.message).toContain("未打开");

  behavior.mode = "denied";
  const denied = await ports.openUrl!.open("https://example.com/denied");
  expect(denied.ok).toBe(false);
  expect(denied.message).toContain("权限");

  behavior.mode = "throw";
  const thrown = await ports.openUrl!.open("https://example.com/throw");
  expect(thrown.ok).toBe(false);
  expect(thrown.message).toContain("未打开");
});

test("HerdrUiPort calls real herdrFocus via hub and factoryExec with honest error codes", async () => {
  const hubCalls: string[] = [];
  const execCalls: string[] = [];
  const codes = { current: "" };
  const fakeHub = {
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
  } as unknown as Parameters<typeof createDefaultV3Ports>[0] extends { hub?: infer H } ? H : never;

  const ports = createDefaultV3Ports({ hub: fakeHub });
  const focused = await ports.herdr.focus({ factoryId: "f1", nodeId: "n1", address: "t3a1" });
  expect(focused.ok).toBe(true);
  expect(focused.connected).toBe(true);
  expect(focused.persisted).toBe(true);
  expect(focused.message).toContain("已在 Herdr 中接管");
  expect(hubCalls).toEqual(["t3a1"]);
  expect(execCalls).toEqual([]);

  codes.current = "HERDR_NOT_INSTALLED";
  const notInstalled = await ports.herdr.focus({ factoryId: "f1", nodeId: "n1", address: "t3a2" });
  expect(notInstalled.ok).toBe(false);
  expect(notInstalled.persisted).toBe(false);
  expect(notInstalled.message).toContain("尚未安装 Herdr");

  const execOnlyHub = {
    factoryExec: {
      herdrFocus: async (address: string) => {
        execCalls.push(address);
        return { ok: false as const, code: "HERDR_UNAVAILABLE" as const };
      },
    },
  } as unknown as Parameters<typeof createDefaultV3Ports>[0] extends { hub?: infer H } ? H : never;
  const execPorts = createDefaultV3Ports({ hub: execOnlyHub });
  const unavailable = await execPorts.herdr.focus({ factoryId: "f1", nodeId: "n1", address: "t3a3" });
  expect(unavailable.ok).toBe(false);
  expect(unavailable.persisted).toBe(false);
  expect(unavailable.message).toContain("Herdr 当前不可用");
  expect(execCalls).toEqual(["t3a3"]);

  const noAdapter = createDefaultV3Ports({
    hub: { getWorker: async () => ({ ok: true }) } as unknown as Parameters<typeof createDefaultV3Ports>[0] extends { hub?: infer H } ? H : never,
  });
  const notWired = await noAdapter.herdr.focus({ factoryId: "f1", nodeId: "n1", address: "t3a4" });
  expect(notWired.ok).toBe(false);
  expect(notWired.connected).toBe(false);
  expect(notWired.persisted).toBe(false);
  expect(notWired.message).toContain("尚未接入");
});

test("HcObservationUiPort maps hub and factoryExec observations and reports missing adapters", async () => {
  const detailAddresses: string[] = [];
  const hubWithMethods = {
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
  } as unknown as Parameters<typeof createDefaultV3Ports>[0] extends { hub?: infer H } ? H : never;

  const ports = createDefaultV3Ports({ hub: hubWithMethods });
  const listed = await ports.hcObservation!.listAllHcTerminals();
  expect(listed.ok).toBe(true);
  expect(listed.machines).toEqual([{ name: "local", state: "online" }]);
  expect(listed.terminals).toEqual([
    { address: "t1", name: null, state: "working", where: "local" },
  ]);
  const detail = await ports.hcObservation!.getHcTerminalDetail("t1");
  expect(detail.ok).toBe(true);
  expect(detail.createdMs).toBe(1_700_000_000_123);
  expect(detailAddresses).toEqual(["t1"]);
  const templates = await ports.hcObservation!.listHerdrTemplates();
  expect(templates.ok).toBe(true);
  expect(templates.templates).toEqual([{ name: "review", content: "review prompt" }]);

  const execHub = {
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
  } as unknown as Parameters<typeof createDefaultV3Ports>[0] extends { hub?: infer H } ? H : never;
  const execPorts = createDefaultV3Ports({ hub: execHub });
  const execList = await execPorts.hcObservation!.listAllHcTerminals();
  expect(execList.ok).toBe(true);
  expect(execList.machines).toEqual([{ name: "mini", state: "ready" }]);
  const execDetail = await execPorts.hcObservation!.getHcTerminalDetail("t-missing");
  expect(execDetail.ok).toBe(false);
  expect(execDetail.createdMs).toBe(null);
  expect(execDetail.message).toContain("WORKER_NOT_FOUND");
  const execTemplates = await execPorts.hcObservation!.listHerdrTemplates();
  expect(execTemplates.ok).toBe(false);

  const empty = createDefaultV3Ports();
  const emptyList = await empty.hcObservation!.listAllHcTerminals();
  expect(emptyList.ok).toBe(false);
  expect(emptyList.machines).toEqual([]);
  const emptyDetail = await empty.hcObservation!.getHcTerminalDetail("t1");
  expect(emptyDetail.ok).toBe(false);
  expect(emptyDetail.createdMs).toBe(null);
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
  const fakeHub = {
    factoryMind: (id: string) => (id === "f1" || id === "f2" ? handle : null),
  } as unknown as Parameters<typeof createDefaultV3Ports>[0] extends { hub?: infer H } ? H : never;

  const ports = createDefaultV3Ports({
    hub: fakeHub,
    initialMinds: { f1: sampleMind("f1"), f2: sampleMind("f2") },
  });

  const promoted = await ports.mindcore.review("f1", "cand-1", "promote");
  expect(reviews).toEqual([{ candidateId: "cand-1", decision: "promote" }]);
  expect(promoted.ok).toBe(true);
  expect(promoted.connected).toBe(true);
  expect(promoted.persisted).toBe(true);
  expect(promoted.snapshot?.rev).toBe(19);
  expect(promoted.snapshot?.candidates.find((c) => c.id === "cand-1")?.status).toBe("promoted");

  const dropped = await ports.mindcore.review("f1", "cand-2", "drop");
  expect(reviews[1]).toEqual({ candidateId: "cand-2", decision: "drop" });
  expect(dropped.persisted).toBe(true);
  expect(dropped.snapshot?.rev).toBe(19);
  expect(dropped.snapshot?.candidates.find((c) => c.id === "cand-2")?.status).toBe("dropped");

  reviewResult = "fail";
  const failed = await ports.mindcore.review("f2", "cand-1", "promote");
  expect(failed.ok).toBe(false);
  expect(failed.persisted).toBe(false);
  expect(failed.snapshot?.candidates[0]?.status).toBe("pending");

  reviewResult = "throw";
  const thrown = await ports.mindcore.review("f2", "cand-1", "promote");
  expect(thrown.ok).toBe(false);
  expect(thrown.persisted).toBe(false);

  const absorbed = await ports.mindcore.absorbAll("f1");
  expect(absorbs).toEqual([{ candidateIds: [] }]);
  expect(absorbed.ok).toBe(true);
  expect(absorbed.persisted).toBe(true);

  const freshAbsorb = createDefaultV3Ports({
    hub: fakeHub,
    initialMinds: { f1: sampleMind("f1") },
  });
  absorbs.length = 0;
  const allAbsorbed = await freshAbsorb.mindcore.absorbAll("f1");
  expect(absorbs).toEqual([{ candidateIds: ["cand-1", "cand-2"] }]);
  expect(allAbsorbed.persisted).toBe(true);
  expect(allAbsorbed.snapshot?.rev).toBe(20);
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
  const fakeHub = {
    factoryMind: (id: string) => (id === "src" ? srcHandle : id === "dst" ? dstHandle : null),
  } as unknown as Parameters<typeof createDefaultV3Ports>[0] extends { hub?: infer H } ? H : never;

  const ports = createDefaultV3Ports({ hub: fakeHub });
  const preview = await ports.mindcore.adoptPreview!("dst", "src");
  expect(preview.ok).toBe(true);
  expect(preview.persisted).toBe(false);
  expect(preview.preview).toEqual({
    sourceMindId: "mind-src",
    records: [
      { id: "r1", kind: "record", text: "偏好内容" },
      { id: "e1", kind: "entry", text: "经验条目" },
    ],
  });
  expect(srcWrites).toEqual([]);

  const missingSrc = await ports.mindcore.adoptPreview!("dst", "nowhere");
  expect(missingSrc.ok).toBe(false);
  expect(missingSrc.preview === undefined).toBe(true);

  const adoptedRecord = await ports.mindcore.adopt!("dst", "mind-src", { recordId: "r1" });
  expect(adoptedRecord.ok).toBe(true);
  expect(adoptedRecord.persisted).toBe(true);
  const adoptedEntry = await ports.mindcore.adopt!("dst", "mind-src", { entryId: "e1" });
  expect(adoptedEntry.ok).toBe(true);
  expect(adoptCalls).toEqual([
    { sourceMindId: "mind-src", recordId: "r1" },
    { sourceMindId: "mind-src", entryId: "e1" },
  ]);

  const missingDst = await ports.mindcore.adopt!("nowhere", "mind-src", { recordId: "r1" });
  expect(missingDst.ok).toBe(false);
  expect(missingDst.persisted).toBe(false);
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
  expect(orche?.elapsed).toBe("01:04");
  expect(orche?.createdMs).toBe(2000);
  expect(orche?.files).toEqual(["src/console-state-ports.ts"]);
  expect(orche?.snippet).toBe("const ports = createDefaultV3Ports();");
  expect(orche?.diff).toBe("+const ports = createDefaultV3Ports();");
  expect(orche?.hasMStarView).toBe(true);
  expect(orche?.previewUrl).toBe("http://127.0.0.1:4321/preview");

  const child = withDetails.lanes[0]?.workers.find((w) => w.addr === "t3a2");
  expect(child?.elapsed).toBe("—");
  expect(child?.createdMs).toBeNull();
  expect(child?.files).toEqual([]);
  expect(child?.snippet).toBe("");
  expect(child?.diff).toBe("");
  expect(child?.hasMStarView).toBe(false);

  const nanWorker = withDetails.lanes[0]?.workers.find((w) => w.addr === "t3a3");
  expect(nanWorker?.elapsed).toBe("—");
  expect(nanWorker?.createdMs).toBeNull();

  const withoutDetails = projectFactoryClusters(base)[0]!;
  const fallback = withoutDetails.lanes[0]?.orche;
  expect(fallback?.elapsed).toBe("01:05");
  expect(fallback?.createdMs).toBe(1000);
  expect(withoutDetails.lanes[0]?.workers[0]?.createdMs).toBeNull();
  expect(fallback?.files).toEqual([]);
  expect(fallback?.snippet).toBe("");
  expect(fallback?.diff).toBe("");
  expect(fallback?.hasMStarView).toBe(false);
});

test("buildGateEventLines formats live v2.consumer status lines cleanly", () => {
  const lines = buildGateEventLines(
    [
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
  expect(lines).toHaveLength(2);
  expect(lines[0]?.text).toContain("hcEvents active");
  expect(lines[0]?.zeroToken).toBe(true);
  expect(lines[1]?.text).toContain("outboxIngestor idle");
});
