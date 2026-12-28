import { expect, test } from "nsh/test";
import type { CanvasRenderingContext2D } from "nsh";
import type { ForemanAlarm } from "../../../packages/hub/src/foreman-alarms.ts";
import type { CanvasNodeItem, FactoryClusterItem } from "./console-state-v3";
import type { MindcoreNodeSnapshot } from "./console-state-ports";
import {
  PET_CUE_LABELS,
  SHELL_AGENT_KINDS,
  aliasCandidatesFromScene,
  bossMachineName,
  hydrateMindsFromScene,
  isAttentionSceneActor,
  isShellNoiseSceneActor,
  level0SceneActors,
  petCueFromSceneEvent,
  petCueFromSceneEvents,
  projectSceneIr,
  routableMentionAlias,
  sceneAttentionSummary,
  subteamSummary,
  type SceneProjectionInput,
} from "./console-state-scene";
import type { PetCue, SceneEventIR, SceneEventKind } from "./components/scene-ir-contract";
import { DEFAULT_PET_SKIN_RENDERER, DEFAULT_PET_THEMES } from "./components/pet-skin";
import { drawWorker } from "./components/worker-art";

const NOW = 1_735_193_000_000;

function makeNode(partial: Partial<CanvasNodeItem> & Pick<CanvasNodeItem, "id" | "kind" | "roleLabel" | "title" | "addr" | "status">): CanvasNodeItem {
  return {
    factoryId: "f-alpha",
    parentId: null,
    harness: "OMP",
    model: "default-high",
    worktree: "feat/main-line",
    statusText: "运行中",
    elapsed: "02:00",
    hetero: false,
    brief: `${partial.title} 的最新简报`,
    l2CardId: null,
    hasMStarView: false,
    mstarViewLabel: null,
    files: [],
    snippet: "",
    diff: "",
    ...partial,
  };
}

function makeMind(factoryId: string, rev: number): MindcoreNodeSnapshot {
  return {
    id: `mind:${factoryId}`,
    factoryId,
    label: "项目心智快照",
    rev,
    cognitionCount: 12,
    cognitionNotes: ["界面保持简洁"],
    candidates: [
      { id: `${factoryId}-c1`, principal: "owner", source: "capture", kind: "preference", text: "偏好深色背景", status: "pending" },
      { id: `${factoryId}-c2`, principal: "owner", source: "capture", kind: "preference", text: "已归并条目", status: "promoted" },
    ],
    liveConnected: true,
  };
}

const CLUSTER_ALPHA: FactoryClusterItem = {
  id: "f-alpha",
  name: "一号项目",
  repoLabel: "alpha-repo",
  featured: true,
  status: "running",
  statusText: "运行中",
  mind: makeMind("f-alpha", 7),
  pendingL2Count: 1,
  activeWorkerCount: 1,
  hasOpenAlarm: true,
  lanes: [
    {
      id: "lane-1",
      orche: makeNode({
        id: "n-orche",
        kind: "orche",
        roleLabel: "orche",
        title: "一号总管",
        addr: "t-orche",
        status: "running",
        l2CardId: "alarm-1",
        createdMs: NOW - 125_000,
      }),
      workers: [
        makeNode({ id: "n-pm", kind: "worker", roleLabel: "pm", title: "交付开发", addr: "t-pm", status: "attention", parentId: "n-orche" }),
        makeNode({ id: "n-mgr", kind: "worker", roleLabel: "mgr", title: "质量核验", addr: "t-mgr", status: "blocked", parentId: "n-orche" }),
        makeNode({ id: "n-drt", kind: "worker", roleLabel: "drt", title: "专项攻坚", addr: "t-drt", status: "done", parentId: "n-orche" }),
      ],
    },
  ],
};

const CLUSTER_BETA: FactoryClusterItem = {
  id: "f-beta",
  name: "二号项目",
  repoLabel: "beta-repo",
  featured: false,
  status: "running",
  statusText: "运行中",
  mind: makeMind("f-beta", 3),
  pendingL2Count: 0,
  activeWorkerCount: 1,
  hasOpenAlarm: false,
  lanes: [
    {
      id: "lane-2",
      orche: makeNode({
        id: "n-mini-orche",
        factoryId: "f-beta",
        kind: "orche",
        roleLabel: "orche",
        title: "远端总管",
        addr: "t-mini-orche",
        status: "running",
      }),
      workers: [],
    },
  ],
};

const ALARMS: readonly ForemanAlarm[] = [
  { alarmId: "alarm-1", factoryId: "f-alpha", reason: "首页配色方案需要你拍板", createdAt: "2026-12-26T10:00:00.000Z", acknowledgedAt: null },
  { alarmId: "alarm-old", factoryId: "f-alpha", reason: "已处理的旧告警", createdAt: "2026-12-25T10:00:00.000Z", acknowledgedAt: "2026-12-25T11:00:00.000Z" },
  { alarmId: "alarm-global", factoryId: null, reason: "整体进度优先级确认", createdAt: "2026-12-26T09:00:00.000Z", acknowledgedAt: null },
];

const BASE_INPUT: SceneProjectionInput = {
  clusters: [CLUSTER_ALPHA, CLUSTER_BETA],
  alarms: ALARMS,
  machines: [
    { name: "local", state: "connected" },
    { name: "local-mini", state: "online" },
    { name: "gcp-vps", state: "offline" },
  ],
  terminals: [
    { address: "t-orche", name: "orche", state: "running", where: "local" },
    { address: "t-mini-orche", name: "mini-orche", state: "running", where: "local-mini" },
    { address: "t-ext-1", name: "外部构建观察", state: "working", where: "gcp-vps" },
    { address: "t-ext-2", name: "外部已接管会话", state: "taking_over", where: "local-mini" },
  ],
  filteredNoiseCount: 23,
  nowMs: NOW,
};

function sceneEvent(kind: SceneEventKind, extra: Partial<SceneEventIR> = {}): SceneEventIR {
  return { id: `ev-${kind}`, kind, occurredAtMs: NOW, ...extra };
}

function collectJsonKeys(value: unknown, into: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectJsonKeys(item, into);
  } else if (typeof value === "object" && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      into.add(key);
      collectJsonKeys(child, into);
    }
  }
}

test("projectSceneIr projects deterministic FactorySceneIR v1 with boss machine labels and zero fake metrics", () => {
  const inputSnapshot = JSON.stringify(BASE_INPUT);
  const first = projectSceneIr(BASE_INPUT);
  const second = projectSceneIr(BASE_INPUT);

  expect(JSON.stringify(first)).toBe(JSON.stringify(second));
  expect(JSON.stringify(BASE_INPUT)).toBe(inputSnapshot);
  expect(first.schemaVersion).toBe(1);
  expect(first.generatedAtMs).toBe(NOW);
  expect(Number.isFinite(projectSceneIr({ clusters: [], alarms: [] }).generatedAtMs)).toBe(true);

  const machineById = new Map(first.machines.map((machine) => [machine.id, machine]));
  expect(machineById.get("local")).toMatchObject({ ownerLabel: "本机电脑", rawName: "local", kind: "local", status: "connected" });
  expect(machineById.get("local-mini")).toMatchObject({ ownerLabel: "工作室 Mini", rawName: "local-mini", status: "connected" });
  expect(machineById.get("gcp-vps")).toMatchObject({ ownerLabel: "云端主机", rawName: "gcp-vps", status: "offline" });

  const actorById = new Map(first.actors.map((actor) => [actor.id, actor]));
  expect(actorById.get("n-orche")).toMatchObject({ kind: "managed_orche", role: "orche", state: "working", machineId: "local" });
  expect(actorById.get("n-pm")).toMatchObject({ kind: "managed_subagent", role: "pm", state: "waiting_decision" });
  expect(actorById.get("n-mgr")).toMatchObject({ role: "mgr", state: "blocked" });
  expect(actorById.get("n-drt")).toMatchObject({ role: "drt", state: "done" });
  expect(actorById.get("n-mini-orche")?.machineId).toBe("local-mini");
  expect(actorById.get("n-orche")?.createdMs).toBe(NOW - 125_000);

  const externalActors = first.actors.filter((actor) => actor.kind === "external_hc");
  expect(externalActors.length).toBe(2);
  expect(externalActors.find((actor) => actor.address === "t-ext-2")).toMatchObject({
    role: "external",
    state: "taking_over",
    takingOver: true,
    machineId: "local-mini",
  });

  const managedTakeoverInput: SceneProjectionInput = {
    ...BASE_INPUT,
    terminals: [...(BASE_INPUT.terminals ?? []), { address: "t-pm", state: "taking_over", where: "local" }],
  };
  expect(projectSceneIr(managedTakeoverInput).actors.find((actor) => actor.id === "n-pm")).toMatchObject({
    state: "taking_over",
    takingOver: true,
  });

  expect(first.decisions.map((decision) => decision.id)).toEqual(["alarm-1", "alarm-global"]);
  const linked = first.decisions[0];
  expect(linked.factoryId).toBe("f-alpha");
  expect(linked.actorId).toBe("n-orche");
  expect(linked.options.length).toBeGreaterThan(0);
  for (const option of linked.options) {
    expect(option.label).not.toContain("promote");
    expect(option.label).not.toContain("absorb");
    expect("selected" in option).toBe(false);
    expect("selectedOptionId" in linked).toBe(false);
  }
  expect(first.decisions[1].factoryId).toBeUndefined();

  const alphaMemory = first.memories.find((memory) => memory.factoryId === "f-alpha");
  expect(alphaMemory).toMatchObject({ scope: "factory", rev: 7, rememberedCount: 12, pendingCount: 1, liveConnected: true });
  expect(alphaMemory?.candidates[0]).toMatchObject({ summary: "偏好深色背景", status: "pending" });
  const overridden = projectSceneIr({ ...BASE_INPUT, mindsByFactory: { "f-alpha": makeMind("f-alpha", 99) } });
  expect(overridden.memories.find((memory) => memory.factoryId === "f-alpha")?.rev).toBe(99);

  expect(first.summary).toEqual({
    activeFactories: 2,
    runningActors: 3,
    externalActors: 2,
    pendingDecisions: 2,
    takingOverActors: 1,
    blockedActors: 1,
    filteredNoiseCount: 23,
  });
  expect(first.factories.find((factory) => factory.id === "f-alpha")).toMatchObject({
    activeActorCount: 1,
    pendingDecisionCount: 1,
    takingOverCount: 0,
  });

  expect(JSON.stringify(first)).not.toContain("%");
  const keys = new Set<string>();
  collectJsonKeys(first, keys);
  for (const key of keys) {
    expect(/percent|percentage|^eta/i.test(key)).toBe(false);
  }
});

test("sceneAttentionSummary and aliasCandidatesFromScene follow Level 0 semantics", () => {
  const base = projectSceneIr(BASE_INPUT);
  const withIdentity: typeof base = {
    ...base,
    actors: base.actors.map((actor) => {
      if (actor.id === "n-orche") {
        return { ...actor, alias: "factory", duty: "总控与协作编排", adoptionMode: "managed" };
      }
      if (actor.id === "n-pm") return { ...actor, alias: "@pm-color", adoptionMode: "managed" };
      if (actor.id === "external:local-mini:t-ext-2") {
        return { ...actor, alias: "vps-relay", adoptionMode: "adopted_external" };
      }
      return actor;
    }),
    exchanges: [
      {
        pairKey: "n-orche::n-mini-orche",
        actorAId: "n-orche",
        actorBId: "n-mini-orche",
        count: 1,
        bidirectional: false,
        latestDirection: "a_to_b",
        latestAtMs: NOW,
        latestKind: "sync",
        latestSummary: "同步进度",
        crossSpace: true,
      },
    ],
    recentExchanges: [
      {
        id: "ex-1",
        fromActorId: "n-orche",
        toActorId: "n-mini-orche",
        fromAlias: "factory",
        toAlias: "mini",
        protocol: "hc_envelope",
        kind: "sync",
        summary: "同步进度",
        body: "<hc from=\"factory\">sync: 同步进度</hc>",
        occurredAtMs: NOW,
      },
    ],
  };

  const summary = sceneAttentionSummary(withIdentity);
  // n-orche owns an attention child (n-pm waiting_decision), t-ext-2 is taking_over,
  // and the global alarm decision is not attached to any attention Foreman.
  expect(summary.count).toBe(3);
  expect(summary.foremanIds).toEqual(["n-orche", "external:local-mini:t-ext-2"]);
  expect(summary.drillTargetId).toBe("n-orche");
  expect(
    sceneAttentionSummary({
      ...withIdentity,
      decisions: withIdentity.decisions.filter((decision) => decision.actorId !== undefined),
    }).count,
  ).toBe(2);

  const candidates = aliasCandidatesFromScene(withIdentity);
  expect(candidates.map((candidate) => candidate.alias)).toEqual(["factory", "pm-color", "vps-relay"]);
  expect(candidates.find((candidate) => candidate.alias === "factory")).toMatchObject({
    id: "n-orche",
    duty: "总控与协作编排",
    adoptionMode: "managed",
    state: "working",
    machineId: "local",
    workspaceLabel: "本机电脑",
  });
  expect(candidates.find((candidate) => candidate.alias === "vps-relay")?.takingOver).toBe(true);
});

test("exchange_observed scene events keep the previous pet cue", () => {
  const fallback: PetCue = { kind: "collaborating", label: PET_CUE_LABELS.collaborating };
  expect(petCueFromSceneEvent(sceneEvent("exchange_observed"), fallback)).toBe(fallback);
  expect(petCueFromSceneEvent(sceneEvent("exchange_observed"))).toEqual({
    kind: "idle",
    label: "悠闲待命",
  });
});

test("projectSceneIr keeps technical English alarm reasons out of Layer 1 decisions", () => {
  const technicalReason = "wake reclaim unproven: worktree running Foreman";
  const ir = projectSceneIr({
    ...BASE_INPUT,
    alarms: [
      { alarmId: "alarm-tech", factoryId: "f-alpha", reason: technicalReason, createdAt: "2026-12-26T10:05:00.000Z", acknowledgedAt: null },
      { alarmId: "alarm-global-tech", factoryId: null, reason: technicalReason, createdAt: "2026-12-26T10:06:00.000Z", acknowledgedAt: null },
    ],
  });
  expect(ir.decisions).toHaveLength(2);
  for (const decision of ir.decisions) {
    expect(decision.summary).toBe("后台值守发现一处异常，等你确认方向。");
    expect(decision.options.map((option) => option.label)).toEqual([
      "确认已知悉并继续观察",
      "暂缓并等待人工接管处理",
    ]);
    const layer1Copy = [decision.title, decision.summary, ...decision.options.map((option) => `${option.label} ${option.impactSummary ?? ""}`)].join("\n");
    for (const banned of ["running", "worktree", "Foreman", technicalReason]) {
      expect(layer1Copy).not.toContain(banned);
    }
  }
  expect(ir.decisions.find((decision) => decision.id === "alarm-tech")?.title).toBe("一号项目：有一件事等你拿主意");
});

test("projectSceneIr decision title uses generic boss copy when alarm factoryId is unknown", () => {
  const rawFactoryId = "unknown-factory-xyz";
  const ir = projectSceneIr({
    ...BASE_INPUT,
    alarms: [
      { alarmId: "alarm-unknown-factory", factoryId: rawFactoryId, reason: "需要你确认", createdAt: "2026-12-26T10:08:00.000Z", acknowledgedAt: null },
    ],
  });
  expect(ir.decisions).toHaveLength(1);
  expect(ir.decisions[0].title).toBe("有一件事等你拿主意");
  expect(ir.decisions[0].title).not.toContain(rawFactoryId);
});

test("projectSceneIr memory projection uses resolved map key when snapshot factoryId is empty", () => {
  const ir = projectSceneIr({
    ...BASE_INPUT,
    mindsByFactory: { "f-from-key": { ...makeMind("f-from-key", 11), factoryId: "" } },
  });
  const memory = ir.memories.find((item) => item.rev === 11);
  expect(memory?.factoryId).toBe("f-from-key");
  expect(memory?.candidates.length).toBeGreaterThan(0);
  for (const candidate of memory?.candidates ?? []) {
    expect(candidate.factoryId).toBe("f-from-key");
  }
});

test("projectSceneIr projects hub-keyed mind snapshots as hub-scope memories", () => {
  const ir = projectSceneIr({
    ...BASE_INPUT,
    mindsByFactory: { hub: { ...makeMind("hub", 13), factoryId: "hub" } },
  });
  const memory = ir.memories.find((item) => item.rev === 13);
  expect(memory?.scope).toBe("hub");
  expect(memory?.factoryId).toBeUndefined();
  for (const candidate of memory?.candidates ?? []) {
    expect(candidate.scope).toBe("hub");
  }
});

test("hydrateMindsFromScene maps hub and factory memories into console mind snapshots", () => {
  const hydrated = hydrateMindsFromScene([
    {
      scope: "hub",
      label: "mind:hub",
      rev: 4,
      rememberedCount: 2,
      pendingCount: 1,
      notes: ["发布前先跑单测", "提交前检查变更"],
      candidates: [
        {
          id: "cnd-hub-1",
          scope: "hub",
          summary: "user: 记住偏好\nassistant: 好的",
          kind: "conversation",
          principal: "hub-chief",
          source: "mindcore",
          status: "pending",
        },
      ],
      liveConnected: true,
    },
    {
      scope: "factory",
      factoryId: "f-alpha",
      label: "mind:factory:f-alpha",
      rev: 2,
      rememberedCount: 1,
      pendingCount: 0,
      notes: ["保留窄屏折叠横幅"],
      candidates: [],
      liveConnected: false,
    },
  ]);
  expect(Object.keys(hydrated).sort()).toEqual(["f-alpha", "hub"]);
  expect(hydrated["hub"]).toEqual({
    id: "mind:hub",
    factoryId: "hub",
    label: "mind:hub",
    rev: 4,
    cognitionCount: 2,
    cognitionNotes: ["发布前先跑单测", "提交前检查变更"],
    candidates: [
      {
        id: "cnd-hub-1",
        principal: "hub-chief",
        source: "mindcore",
        kind: "conversation",
        text: "user: 记住偏好\nassistant: 好的",
        status: "pending",
      },
    ],
    liveConnected: true,
  });
  expect(hydrated["f-alpha"]).toMatchObject({
    factoryId: "f-alpha",
    cognitionCount: 1,
    liveConnected: false,
  });
});

test("hydrateMindsFromScene merges into existing snapshots preserving prior id and metadata", () => {
  const existing: Record<string, MindcoreNodeSnapshot> = {
    hub: {
      id: "custom-hub-mind",
      factoryId: "hub",
      label: "prior-label",
      rev: 1,
      cognitionCount: 1,
      cognitionNotes: ["旧偏好"],
      candidates: [
        { id: "cnd-keep", principal: "old-principal", source: "old-source", kind: "note", text: "保留条目", status: "pending" },
        { id: "cnd-hub-1", principal: "old-principal", source: "old-source", kind: "note", text: "旧摘要", status: "pending" },
      ],
      liveConnected: false,
    },
    "f-untouched": {
      id: "mind:f-untouched",
      factoryId: "f-untouched",
      label: "untouched",
      rev: 9,
      cognitionCount: 2,
      cognitionNotes: ["保持"],
      candidates: [],
      liveConnected: true,
    },
  };
  const hydrated = hydrateMindsFromScene(
    [
      {
        scope: "hub",
        label: "mind:hub",
        rev: 5,
        rememberedCount: 3,
        pendingCount: 1,
        notes: ["新偏好"],
        candidates: [
          {
            id: "cnd-hub-1",
            scope: "hub",
            summary: "新摘要",
            kind: "conversation",
            principal: "hub-chief",
            source: "mindcore",
            status: "promoted",
          },
          {
            id: "cnd-new",
            scope: "hub",
            summary: "新增条目",
            kind: "conversation",
            principal: "hub-chief",
            source: "mindcore",
            status: "pending",
          },
        ],
        liveConnected: true,
      },
    ],
    existing,
  );
  const hub = hydrated["hub"]!;
  expect(hub).toMatchObject({
    id: "custom-hub-mind",
    factoryId: "hub",
    label: "mind:hub",
    rev: 5,
    cognitionCount: 3,
    cognitionNotes: ["新偏好"],
    liveConnected: true,
  });
  expect(hub.candidates.map((candidate) => candidate.id)).toEqual(["cnd-keep", "cnd-hub-1", "cnd-new"]);
  expect(hub.candidates.find((candidate) => candidate.id === "cnd-keep")).toMatchObject({
    text: "保留条目",
    principal: "old-principal",
    status: "pending",
  });
  expect(hub.candidates.find((candidate) => candidate.id === "cnd-hub-1")).toMatchObject({
    text: "新摘要",
    status: "promoted",
  });
  expect(hydrated["f-untouched"]).toEqual(existing["f-untouched"]);
});

test("projectSceneIr maps node previewUrl onto managed actors and marks MStar View available", () => {
  const node = makeNode({
    id: "n-preview",
    kind: "worker",
    roleLabel: "pm",
    title: "预览节点",
    addr: "t-preview",
    status: "running",
    hasMStarView: false,
    previewUrl: "http://127.0.0.1:4321/preview",
  });
  const ir = projectSceneIr({
    ...BASE_INPUT,
    clusters: [{ ...CLUSTER_ALPHA, lanes: [{ id: "lane-preview", orche: node, workers: [] }] }],
    alarms: [],
  });
  expect(ir.actors.find((item) => item.id === "n-preview")).toMatchObject({
    previewUrl: "http://127.0.0.1:4321/preview",
    hasMStarView: true,
  });
});

test("bossMachineName maps known machine ids and raw names to Layer 1 owner labels", () => {
  for (const [id, raw, label] of [
    ["local", "local", "本机电脑"],
    ["local-mini", "local-mini", "工作室 Mini"],
    ["gcp-vps", "gcp-vps", "云端主机"],
    ["mini-alias", "local-mini · 100.108.6.56", "工作室 Mini"],
    ["unknown-box", "我的另一台主机", "我的另一台主机"],
  ] as const) {
    expect(bossMachineName(id, raw)).toBe(label);
  }
});

test("PET_CUE_LABELS and scene event mapping cover all 6 boss cues", () => {
  expect(PET_CUE_LABELS).toEqual({
    idle: "悠闲待命",
    working: "忙碌干活",
    collaborating: "团队配合中",
    deliverable_ready: "带回好消息",
    needs_control: "想听你的看法",
    taking_over: "你正在亲自处理",
  });

  for (const [kind, cueKind, label] of [
    ["actor_started", "working", "忙碌干活"],
    ["actor_progressed", "working", "忙碌干活"],
    ["actors_collaborating", "collaborating", "团队配合中"],
    ["deliverable_ready", "deliverable_ready", "带回好消息"],
    ["decision_requested", "needs_control", "想听你的看法"],
    ["actor_blocked", "needs_control", "想听你的看法"],
    ["takeover_changed", "taking_over", "你正在亲自处理"],
  ] as const) {
    const cue = petCueFromSceneEvent(sceneEvent(kind, { actorId: "n-orche", count: 2 }));
    expect(cue).toMatchObject({ kind: cueKind, label, sourceNodeId: "n-orche", count: 2 });
  }

  const fallback: PetCue = { kind: "collaborating", label: PET_CUE_LABELS.collaborating };
  for (const kind of ["noise_filtered", "memory_updated"] as const) {
    expect(petCueFromSceneEvent(sceneEvent(kind), fallback)).toBe(fallback);
    expect(petCueFromSceneEvent(sceneEvent(kind))).toEqual({ kind: "idle", label: "悠闲待命" });
  }
  expect(petCueFromSceneEvent(null, fallback)).toBe(fallback);
  expect(petCueFromSceneEvent(null)).toEqual({ kind: "idle", label: "悠闲待命" });
  expect(petCueFromSceneEvent(sceneEvent("takeover_changed", { label: "交还给团队" }), fallback)).toBe(fallback);

  expect(
    petCueFromSceneEvents([
      sceneEvent("actor_started"),
      sceneEvent("deliverable_ready"),
      sceneEvent("noise_filtered"),
    ]),
  ).toMatchObject({ kind: "deliverable_ready", label: "带回好消息" });
  expect(petCueFromSceneEvents([sceneEvent("noise_filtered")], fallback)).toBe(fallback);
  expect(petCueFromSceneEvents([])).toEqual({ kind: "idle", label: "悠闲待命" });
});

function createRecordingCanvas() {
  const rects: { x: number; y: number; w: number; h: number; color: string }[] = [];
  const cx = {
    fillStyle: "",
    save() {},
    restore() {},
    translate() {},
    scale() {},
    fillRect(x: number, y: number, w: number, h: number) {
      rects.push({ x, y, w, h, color: String(this.fillStyle) });
    },
  };
  return { cx: cx as unknown as CanvasRenderingContext2D, rects };
}

test("PetSkinRenderer keeps default+idle compatible with drawWorker and draws integer pixels per cue/theme", () => {
  expect(DEFAULT_PET_THEMES.length).toBeGreaterThanOrEqual(3);
  const themeIds = DEFAULT_PET_THEMES.map((theme) => theme.id);
  for (const id of ["default", "sentinel", "engineer"]) {
    expect(themeIds).toContain(id);
  }
  for (const theme of DEFAULT_PET_THEMES) {
    expect(theme.label.length).toBeGreaterThan(0);
    for (const color of [theme.accent, theme.hat, theme.body]) {
      expect(color).toMatch(/^#[0-9a-f]{6}$/i);
    }
  }

  const defaultTheme = DEFAULT_PET_THEMES[0];
  const idleCanvas = createRecordingCanvas();
  DEFAULT_PET_SKIN_RENDERER.draw(idleCanvas.cx, { width: 64, height: 64 }, "idle", defaultTheme);

  const baselineCanvas = createRecordingCanvas();
  drawWorker(baselineCanvas.cx, 26, 12, false);
  expect(idleCanvas.rects).toEqual(baselineCanvas.rects);

  const cues = ["idle", "working", "collaborating", "deliverable_ready", "needs_control", "taking_over"] as const;
  const signatures = new Set<string>();
  for (const theme of DEFAULT_PET_THEMES) {
    for (const cue of cues) {
      const canvas = createRecordingCanvas();
      DEFAULT_PET_SKIN_RENDERER.draw(canvas.cx, { width: 64, height: 64 }, cue, theme);
      expect(canvas.rects.length).toBeGreaterThan(0);
      for (const rect of canvas.rects) {
        expect([rect.x, rect.y, rect.w, rect.h].every(Number.isInteger)).toBe(true);
      }
      if (theme.id === "default") signatures.add(JSON.stringify(canvas.rects));
    }
  }
  expect(signatures.size).toBe(cues.length);

  const sentinelIdle = createRecordingCanvas();
  DEFAULT_PET_SKIN_RENDERER.draw(sentinelIdle.cx, { width: 64, height: 64 }, "idle", DEFAULT_PET_THEMES[1]);
  expect(JSON.stringify(sentinelIdle.rects)).not.toBe(JSON.stringify(idleCanvas.rects));
});

test("shared scene predicates match sceneAttentionSummary and routableMentionAlias enforces parser grammar", () => {
  const ir = projectSceneIr(BASE_INPUT);
  const shell = { ...ir.actors[0]!, id: "sh-local", parentId: "n-orche", agentKind: "zsh" };
  const withShell = { ...ir, actors: [...ir.actors, shell] };
  expect(SHELL_AGENT_KINDS.zsh).toBe(true);
  expect(isShellNoiseSceneActor(shell)).toBe(true);
  expect(level0SceneActors(withShell.actors).some((actor) => actor.id === "sh-local")).toBe(false);

  const roots = level0SceneActors(withShell.actors);
  for (const root of roots) {
    const sub = subteamSummary(root.id, withShell.actors);
    expect(sub.children.every((child) => child.parentId === root.id && !isShellNoiseSceneActor(child))).toBe(true);
    expect(sub.attentionCount).toBe(sub.children.filter(isAttentionSceneActor).length);
    expect(sub.hasAttention).toBe(sub.attentionCount > 0);
  }
  const summary = sceneAttentionSummary(withShell);
  expect(summary.foremanIds.every((id) => roots.some((root) => root.id === id))).toBe(true);

  expect(routableMentionAlias(" @factory-lead ")).toBe("factory-lead");
  expect(routableMentionAlias("pm_1")).toBe("pm_1");
  expect(routableMentionAlias("")).toBe("");
  expect(routableMentionAlias(undefined)).toBe("");
  expect(routableMentionAlias("移动端配色核对")).toBe("");
  expect(routableMentionAlias("p2-orche 配色核对")).toBe("");
  expect(routableMentionAlias("has space")).toBe("");
});

test("projectSceneIr passes v0.8 optional fields only when provided and merges sceneDecisions by id", () => {
  const bare = projectSceneIr(BASE_INPUT);
  for (const factory of bare.factories) {
    expect("repos" in factory).toBe(false);
    expect("harnessSummary" in factory).toBe(false);
  }
  for (const memory of bare.memories) {
    expect("mcpBinaryAvailable" in memory).toBe(false);
    expect("mcpCommandHint" in memory).toBe(false);
  }
  for (const decision of bare.decisions) {
    expect("source" in decision).toBe(false);
    expect("targetAlias" in decision).toBe(false);
  }

  const enriched = projectSceneIr({
    ...BASE_INPUT,
    factoryRepos: {
      "f-alpha": [
        { repoHandle: "repo-1", displayName: "主仓", defaultBranch: "main" },
        { repoHandle: "repo-2", displayName: "文档仓", defaultBranch: "trunk", path: "/docs" },
      ],
    },
    factoryHarnessSummaries: {
      "f-alpha": {
        activeWorkflows: 3,
        pendingBundleCount: 2,
        pendingDecisionCount: 4,
        updatedAtMs: NOW - 1000,
        source: "fallback",
      },
    },
    mcpBinaryAvailable: false,
    mcpCommandHint: "mstar-factory-mind",
    sceneDecisions: [
      {
        id: "alarm-1",
        title: "带 source 的告警决策",
        summary: "附带来源",
        options: [{ id: "ack", label: "已知悉" }],
        createdMs: NOW,
        source: "alarm",
        targetAlias: "chief-1",
      },
      {
        id: "dec-outbox-1",
        factoryId: "f-alpha",
        title: "是否继续派单",
        summary: "等待拍板",
        options: [{ id: "yes", label: "继续", impactSummary: "派发下一任务" }],
        createdMs: NOW - 500,
        source: "outbox",
        targetAlias: "orche-lead",
      },
    ],
  });

  const alphaFactory = enriched.factories.find((factory) => factory.id === "f-alpha")!;
  expect(alphaFactory.repos?.map((repo) => repo.repoHandle)).toEqual(["repo-1", "repo-2"]);
  expect(alphaFactory.harnessSummary).toEqual({
    activeWorkflows: 3,
    pendingBundleCount: 2,
    pendingDecisionCount: 4,
    updatedAtMs: NOW - 1000,
    source: "fallback",
  });
  for (const memory of enriched.memories) {
    expect(memory.mcpBinaryAvailable).toBe(false);
    expect(memory.mcpCommandHint).toBe("mstar-factory-mind");
  }

  const ids = enriched.decisions.map((decision) => decision.id);
  expect(ids.filter((id) => id === "alarm-1")).toHaveLength(1);
  expect(ids).toContain("dec-outbox-1");
  expect(enriched.decisions.find((decision) => decision.id === "alarm-1")).toMatchObject({
    source: "alarm",
    targetAlias: "chief-1",
  });
  expect(enriched.decisions.find((decision) => decision.id === "dec-outbox-1")).toMatchObject({
    source: "outbox",
    targetAlias: "orche-lead",
  });
});
