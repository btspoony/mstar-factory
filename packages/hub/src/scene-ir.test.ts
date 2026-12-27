import { describe, expect, expectTypeOf, it } from "vitest";

import {
  buildFactorySceneIR,
  derivePetCueFromScene,
  toSceneEventIR,
  type FactorySceneIR,
  type FactorySceneInput,
  type PetCueKind,
  type SceneActorIR,
  type SceneActorState,
  type SceneActorUsageIR,
  type SceneDecisionIR,
  type SceneRefusalNoticeIR,
  type SceneToolCallIR,
  type SceneEventIR,
  type SceneEventKind,
  type SceneFactoryIR,
  type SceneMachineIR,
  type SceneMemoryIR,
} from "./scene-ir.js";

function machine(id: string, overrides: Partial<SceneMachineIR> = {}): SceneMachineIR {
  return {
    id,
    ownerLabel: `Owner ${id}`,
    rawName: `raw-${id}`,
    kind: "local",
    status: "connected",
    ...overrides,
  };
}

function factory(id: string, overrides: Partial<SceneFactoryIR> = {}): SceneFactoryIR {
  return {
    id,
    name: `Factory ${id}`,
    activeActorCount: 0,
    pendingDecisionCount: 0,
    takingOverCount: 0,
    ...overrides,
  };
}

function actor(id: string, overrides: Partial<SceneActorIR> = {}): SceneActorIR {
  return {
    id,
    address: `addr-${id}`,
    machineId: "machine-a",
    kind: "managed_orche",
    role: "orche",
    title: `Actor ${id}`,
    statusSummary: "",
    state: "idle",
    takingOver: false,
    createdMs: null,
    updatedMs: null,
    hasMStarView: false,
    ...overrides,
  };
}

function decision(id: string, overrides: Partial<SceneDecisionIR> = {}): SceneDecisionIR {
  return {
    id,
    title: `Decision ${id}`,
    summary: "",
    options: [],
    createdMs: 0,
    ...overrides,
  };
}

function memory(scope: SceneMemoryIR["scope"], overrides: Partial<SceneMemoryIR> = {}): SceneMemoryIR {
  return {
    scope,
    label: `${scope}-memory`,
    rev: 1,
    rememberedCount: 0,
    pendingCount: 0,
    notes: [],
    candidates: [],
    liveConnected: false,
    ...overrides,
  };
}

function scene(overrides: Partial<FactorySceneInput> = {}): FactorySceneIR {
  return buildFactorySceneIR({
    generatedAtMs: 1_000,
    machines: [],
    factories: [],
    actors: [],
    decisions: [],
    memories: [],
    ...overrides,
  });
}

function event(
  kind: SceneEventKind,
  occurredAtMs: number,
  overrides: Partial<Omit<SceneEventIR, "kind" | "occurredAtMs">> = {},
): SceneEventIR {
  return toSceneEventIR({ kind, occurredAtMs, ...overrides });
}

describe("scene IR type shape", () => {
  it("accepts a fully populated scene and round-trips every field", () => {
    const fullMachine = machine("m1", {
      kind: "tailscale",
      status: "offline",
      endpointHint: "100.64.0.1",
    });
    const fullFactory = factory("f1", {
      repoHandle: "repo_a",
      repoDisplayName: "Repo A",
      defaultBranch: "main",
      activeActorCount: 1,
      pendingDecisionCount: 1,
      takingOverCount: 0,
    });
    const fullActor = actor("a1", {
      factoryId: "f1",
      parentId: "a0",
      kind: "external_hc",
      role: "external",
      state: "working",
      takingOver: true,
      createdMs: 10,
      updatedMs: 20,
      repoDisplayName: "Repo A",
      branch: "feat/x",
      engineProfile: "codex",
      modelName: "gpt-5",
      previewUrl: "http://localhost:3000",
      hasMStarView: true,
      bundleId: "b1",
      prRef: "#12",
      touchedFiles: ["a.ts"],
      diffSummary: "+1 -1",
      snippet: "const x = 1;",
      currentStep: "Reviewing diff",
      resumeToken: "resume-1",
      usage: {
        inputTokens: 10,
        outputTokens: 4,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: 2,
        costUsd: 0.01,
        contextWindowUsed: 100,
        contextWindowSize: 200000,
      },
      recentToolCalls: [
        { id: "call-1", name: "read", status: "completed", isError: false, exitCode: 0, diff: "+1" },
        { id: "call-2", name: "write", status: "failed" },
      ],
    });
    const fullDecision = decision("d1", {
      factoryId: "f1",
      actorId: "a1",
      summary: "Choose",
      options: [{ id: "o1", label: "Yes", impactSummary: "Ships" }],
      createdMs: 30,
      previewUrl: "http://localhost:3000/d",
      bundleId: "b2",
      prRef: "#13",
      key: "k",
      revision: 2,
    });
    const fullMemory = memory("hub", {
      factoryId: "f1",
      rev: 3,
      rememberedCount: 4,
      pendingCount: 5,
      notes: ["note"],
      candidates: [
        {
          id: "c1",
          scope: "factory",
          factoryId: "f1",
          summary: "s",
          kind: "fact",
          principal: "p",
          source: "src",
          status: "pending",
        },
      ],
      liveConnected: true,
    });

    const built = buildFactorySceneIR({
      generatedAtMs: 42,
      machines: [fullMachine],
      factories: [fullFactory],
      actors: [fullActor],
      decisions: [fullDecision],
      memories: [fullMemory],
      filteredNoiseCount: 7,
    });

    expect(built.schemaVersion).toBe(1);
    expect(built.generatedAtMs).toBe(42);
    expect(built.machines).toEqual([fullMachine]);
    expect(built.factories).toEqual([fullFactory]);
    expect(built.actors).toEqual([fullActor]);
    expect(built.decisions).toEqual([fullDecision]);
    expect(built.memories).toEqual([fullMemory]);
  });

  it("locks literal unions and readonly shapes", () => {
    expectTypeOf<FactorySceneIR["schemaVersion"]>().toEqualTypeOf<1>();
    expectTypeOf<Pick<FactorySceneIR, "generatedAtMs">>().toEqualTypeOf<{
      readonly generatedAtMs: number;
    }>();
    expectTypeOf<Pick<SceneActorIR, "id" | "takingOver">>().toEqualTypeOf<{
      readonly id: string;
      readonly takingOver: boolean;
    }>();
    expectTypeOf<SceneActorIR["createdMs"]>().toEqualTypeOf<number | null>();
    expectTypeOf<SceneActorIR["touchedFiles"]>().toEqualTypeOf<readonly string[] | undefined>();
    expectTypeOf<SceneDecisionIR["revision"]>().toEqualTypeOf<string | number | undefined>();
    expectTypeOf<SceneActorState>().toEqualTypeOf<
      "idle" | "working" | "waiting_decision" | "blocked" | "done" | "taking_over"
    >();
    expectTypeOf<SceneEventKind>().toEqualTypeOf<
      | "actor_started"
      | "actor_progressed"
      | "actors_collaborating"
      | "deliverable_ready"
      | "decision_requested"
      | "actor_blocked"
      | "takeover_changed"
      | "noise_filtered"
      | "memory_updated"
    >();
    expectTypeOf<PetCueKind>().toEqualTypeOf<
      "idle" | "working" | "collaborating" | "deliverable_ready" | "needs_control" | "taking_over"
    >();
    expectTypeOf<SceneToolCallIR>().toEqualTypeOf<{
      readonly id: string;
      readonly name: string;
      readonly status: "pending" | "running" | "completed" | "failed";
      readonly isError?: boolean;
      readonly exitCode?: number;
      readonly diff?: string;
    }>();
    expectTypeOf<SceneActorUsageIR>().toEqualTypeOf<{
      readonly inputTokens: number | null;
      readonly outputTokens: number | null;
      readonly cacheReadTokens: number | null;
      readonly cacheWriteTokens: number | null;
      readonly reasoningTokens: number | null;
      readonly costUsd: number | null;
      readonly contextWindowUsed: number | null;
      readonly contextWindowSize: number | null;
    }>();
    expectTypeOf<SceneRefusalNoticeIR>().toEqualTypeOf<{
      readonly code:
        | "HOST_AUTH_UNAVAILABLE"
        | "UNSUPPORTED"
        | "TIMEOUT"
        | "CANCELLED"
        | "NOT_INSTALLED"
        | "PROBE_FAILED"
        | "PROVIDER_FAILED"
        | "INVALID_REQUEST"
        | "RATE_LIMITED"
        | "QUOTA_EXCEEDED"
        | "MODEL_NOT_FOUND"
        | "CONTEXT_OVERFLOW";
      readonly retryable: boolean;
      readonly promptDispatched?: boolean;
      readonly message: string;
    }>();
    expectTypeOf<SceneActorIR["currentStep"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<SceneActorIR["resumeToken"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<SceneActorIR["usage"]>().toEqualTypeOf<SceneActorUsageIR | undefined>();
    expectTypeOf<SceneActorIR["recentToolCalls"]>().toEqualTypeOf<readonly SceneToolCallIR[] | undefined>();
  });
});

describe("buildFactorySceneIR", () => {
  it("sorts machines, factories, actors and decisions by id ascending", () => {
    const built = scene({
      machines: [machine("m_c"), machine("m_a"), machine("m_b")],
      factories: [factory("f_c"), factory("f_a"), factory("f_b")],
      actors: [actor("a_c"), actor("a_a"), actor("a_b")],
      decisions: [decision("d_c"), decision("d_a"), decision("d_b")],
    });

    expect(built.machines.map((item) => item.id)).toEqual(["m_a", "m_b", "m_c"]);
    expect(built.factories.map((item) => item.id)).toEqual(["f_a", "f_b", "f_c"]);
    expect(built.actors.map((item) => item.id)).toEqual(["a_a", "a_b", "a_c"]);
    expect(built.decisions.map((item) => item.id)).toEqual(["d_a", "d_b", "d_c"]);
  });

  it("orders memories hub before factory, then by factoryId with missing factoryId first", () => {
    const built = scene({
      memories: [
        memory("factory", { factoryId: "f_b", label: "fb" }),
        memory("hub", { factoryId: "f_z", label: "hz" }),
        memory("factory", { factoryId: "f_a", label: "fa" }),
        memory("hub", { label: "h-none" }),
        memory("factory", { label: "f-none" }),
      ],
    });

    expect(built.memories.map((item) => item.label)).toEqual([
      "h-none",
      "hz",
      "f-none",
      "fa",
      "fb",
    ]);
  });

  it("returns fresh arrays and leaves the input untouched", () => {
    const machines = Object.freeze([machine("m_b"), machine("m_a")]);
    const factories = Object.freeze([factory("f_b"), factory("f_a")]);
    const actors = Object.freeze([actor("a_b"), actor("a_a")]);
    const decisions = Object.freeze([decision("d_b"), decision("d_a")]);
    const memories = Object.freeze([
      memory("factory", { factoryId: "f_b", label: "fb" }),
      memory("hub", { label: "h" }),
    ]);

    const built = buildFactorySceneIR({
      generatedAtMs: 77,
      machines,
      factories,
      actors,
      decisions,
      memories,
    });

    expect(machines.map((item) => item.id)).toEqual(["m_b", "m_a"]);
    expect(factories.map((item) => item.id)).toEqual(["f_b", "f_a"]);
    expect(actors.map((item) => item.id)).toEqual(["a_b", "a_a"]);
    expect(decisions.map((item) => item.id)).toEqual(["d_b", "d_a"]);
    expect(memories.map((item) => item.label)).toEqual(["fb", "h"]);

    expect(built.machines).not.toBe(machines);
    expect(built.factories).not.toBe(factories);
    expect(built.actors).not.toBe(actors);
    expect(built.decisions).not.toBe(decisions);
    expect(built.memories).not.toBe(memories);
    expect(built.machines.map((item) => item.id)).toEqual(["m_a", "m_b"]);
    expect(built.memories.map((item) => item.label)).toEqual(["h", "fb"]);
  });

  it("derives summary counts and defaults filteredNoiseCount to zero", () => {
    const built = scene({
      factories: [factory("f1"), factory("f2")],
      actors: [
        actor("a1", { state: "working" }),
        actor("a2", { state: "working", kind: "external_hc" }),
        actor("a3", { state: "blocked", takingOver: true }),
        actor("a4", { state: "idle", kind: "external_hc" }),
      ],
      decisions: [decision("d1")],
    });

    expect(built.summary).toEqual({
      activeFactories: 2,
      runningActors: 2,
      externalActors: 2,
      pendingDecisions: 1,
      takingOverActors: 1,
      blockedActors: 1,
      filteredNoiseCount: 0,
    });
  });

  it("defaults an empty scene to zero counts", () => {
    expect(scene().summary).toEqual({
      activeFactories: 0,
      runningActors: 0,
      externalActors: 0,
      pendingDecisions: 0,
      takingOverActors: 0,
      blockedActors: 0,
      filteredNoiseCount: 0,
    });
  });

  it("carries an explicit filteredNoiseCount", () => {
    expect(scene({ filteredNoiseCount: 9 }).summary.filteredNoiseCount).toBe(9);
  });

  it("is deterministic for identical input", () => {
    const input: FactorySceneInput = {
      generatedAtMs: 555,
      machines: [machine("m2"), machine("m1")],
      factories: [factory("f1")],
      actors: [actor("a2", { state: "working" }), actor("a1")],
      decisions: [decision("d1")],
      memories: [memory("factory", { factoryId: "f2" }), memory("hub")],
      filteredNoiseCount: 3,
    };

    const first = buildFactorySceneIR(input);
    const second = buildFactorySceneIR(input);
    expect(first).toEqual(second);
    expect(first.generatedAtMs).toBe(555);
  });
});

describe("toSceneEventIR", () => {
  it("derives a field-encoded default id with a monotonic sequence suffix", () => {
    const full = toSceneEventIR({
      kind: "actor_progressed",
      occurredAtMs: 1_234,
      actorId: "a1",
      relatedActorId: "a2",
      factoryId: "f1",
      machineId: "m1",
      count: 3,
    });
    const fullAgain = toSceneEventIR({
      kind: "actor_progressed",
      occurredAtMs: 1_234,
      actorId: "a1",
      relatedActorId: "a2",
      factoryId: "f1",
      machineId: "m1",
      count: 3,
    });
    const fullFields = JSON.parse(full.id) as unknown[];
    expect(fullFields.slice(0, 8)).toEqual(["actor_progressed", 1234, "a1", "a2", "f1", "m1", 3, null]);
    expect(typeof fullFields[8]).toBe("number");
    expect(full.id).not.toBe(fullAgain.id);

    const minimal = toSceneEventIR({ kind: "actor_started", occurredAtMs: 500 });
    expect((JSON.parse(minimal.id) as unknown[]).slice(0, 8)).toEqual([
      "actor_started",
      500,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);

    const zeroCount = toSceneEventIR({ kind: "noise_filtered", occurredAtMs: 0, count: 0 });
    const zeroAgain = toSceneEventIR({ kind: "noise_filtered", occurredAtMs: 0, count: 0 });
    expect((JSON.parse(zeroCount.id) as unknown[]).slice(0, 8)).toEqual([
      "noise_filtered",
      0,
      null,
      null,
      null,
      null,
      0,
      null,
    ]);
    expect(zeroAgain.id).not.toBe(zeroCount.id);
  });

  it("keeps same-batch default ids unique for identical events", () => {
    const batch = Array.from({ length: 8 }, () =>
      toSceneEventIR({ kind: "actor_progressed", occurredAtMs: 42, actorId: "a1", label: "tick" }),
    );
    expect(new Set(batch.map((item) => item.id)).size).toBe(batch.length);
    const sequences = batch.map((item) => (JSON.parse(item.id) as unknown[])[8] as number);
    for (let index = 1; index < sequences.length; index += 1) {
      expect(sequences[index]).toBe((sequences[index - 1] ?? 0) + 1);
    }
  });

  it("derives distinct field encodings for differing labels and colon-bearing fields", () => {
    const base = {
      kind: "decision_requested" as const,
      occurredAtMs: 1_234,
      actorId: "a1",
      count: 1,
    };
    const approve = toSceneEventIR({ ...base, label: "Approve" });
    const reject = toSceneEventIR({ ...base, label: "Reject" });
    expect((JSON.parse(approve.id) as unknown[]).slice(0, 8)).not.toEqual(
      (JSON.parse(reject.id) as unknown[]).slice(0, 8),
    );
    const colonActor = toSceneEventIR({
      kind: "actor_progressed",
      occurredAtMs: 1_234,
      actorId: "a:b",
      label: "same",
    });
    const splitActors = toSceneEventIR({
      kind: "actor_progressed",
      occurredAtMs: 1_234,
      actorId: "a",
      relatedActorId: "b",
      label: "same",
    });
    expect((JSON.parse(colonActor.id) as unknown[]).slice(0, 8)).not.toEqual(
      (JSON.parse(splitActors.id) as unknown[]).slice(0, 8),
    );
  });

  it("keeps an explicit id", () => {
    const evt = toSceneEventIR({ id: "evt-1", kind: "actor_started", occurredAtMs: 10 });
    expect(evt.id).toBe("evt-1");
    const again = toSceneEventIR({ id: "evt-1", kind: "actor_started", occurredAtMs: 10 });
    expect(again.id).toBe("evt-1");
  });

  it("omits undefined optional fields from the emitted object", () => {
    const evt = toSceneEventIR({ kind: "actor_started", occurredAtMs: 10 });
    const fields = JSON.parse(evt.id) as unknown[];
    expect(fields.slice(0, 8)).toEqual([
      "actor_started",
      10,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(typeof fields[8]).toBe("number");
    expect(evt).toEqual({
      id: evt.id,
      kind: "actor_started",
      occurredAtMs: 10,
    });
    expect(Object.keys(evt).sort()).toEqual(["id", "kind", "occurredAtMs"]);
  });

  it("includes every defined optional field including zero count and empty label", () => {
    const evt = toSceneEventIR({
      id: "evt-2",
      kind: "actor_blocked",
      occurredAtMs: 20,
      actorId: "a1",
      relatedActorId: "a2",
      factoryId: "f1",
      machineId: "m1",
      count: 0,
      label: "",
    });
    expect(evt).toEqual({
      id: "evt-2",
      kind: "actor_blocked",
      occurredAtMs: 20,
      actorId: "a1",
      relatedActorId: "a2",
      factoryId: "f1",
      machineId: "m1",
      count: 0,
      label: "",
    });
  });
});

describe("derivePetCueFromScene", () => {
  it("returns idle with no sourceNodeId or count by default", () => {
    const cue = derivePetCueFromScene(scene());
    expect(cue).toEqual({ kind: "idle", label: "悠闲待命" });
    expect("sourceNodeId" in cue).toBe(false);
    expect("count" in cue).toBe(false);
  });

  it("stays idle for unrelated events", () => {
    const cue = derivePetCueFromScene(scene(), [
      event("noise_filtered", 100, { count: 2 }),
      event("memory_updated", 200),
      event("takeover_changed", 300),
    ]);
    expect(cue).toEqual({ kind: "idle", label: "悠闲待命" });
  });

  it("prioritizes taking_over above every other signal", () => {
    const built = scene({
      actors: [
        actor("a1", { state: "blocked" }),
        actor("a3", { takingOver: true }),
        actor("a2", { takingOver: true, state: "taking_over" }),
      ],
      decisions: [decision("d1")],
    });
    const cue = derivePetCueFromScene(built, [
      event("deliverable_ready", 500, { actorId: "a1" }),
      event("decision_requested", 400, { actorId: "a1" }),
      event("actors_collaborating", 300, { actorId: "a1" }),
      event("actor_progressed", 200, { actorId: "a1" }),
    ]);
    expect(cue).toEqual({
      kind: "taking_over",
      sourceNodeId: "a2",
      count: 2,
      label: "你正在亲自处理",
    });
  });

  it("needs_control from pending decisions picks the first decision id", () => {
    const cue = derivePetCueFromScene(scene({ decisions: [decision("d2"), decision("d1")] }));
    expect(cue).toEqual({
      kind: "needs_control",
      sourceNodeId: "d1",
      count: 2,
      label: "想听你的看法",
    });
  });

  it("needs_control from blocked actors picks the first blocked actor id", () => {
    const cue = derivePetCueFromScene(
      scene({
        actors: [
          actor("a2", { state: "blocked" }),
          actor("a1", { state: "blocked" }),
          actor("a0", { state: "idle" }),
        ],
      }),
    );
    expect(cue).toEqual({
      kind: "needs_control",
      sourceNodeId: "a1",
      count: 2,
      label: "想听你的看法",
    });
  });

  it("needs_control from events uses the latest relevant event actorId and sums scene decisions and blocked actors", () => {
    const cue = derivePetCueFromScene(
      scene({ decisions: [decision("d1")], actors: [actor("a1", { state: "blocked" })] }),
      [
        event("decision_requested", 100, { actorId: "a9" }),
        event("actor_blocked", 300, { actorId: "a8" }),
        event("decision_requested", 200, { actorId: "a7" }),
      ],
    );
    expect(cue).toEqual({
      kind: "needs_control",
      sourceNodeId: "a8",
      count: 2,
      label: "想听你的看法",
    });
  });

  it("needs_control tie-breaks relevant events by later input order", () => {
    const cue = derivePetCueFromScene(scene(), [
      event("decision_requested", 100, { actorId: "a_first" }),
      event("actor_blocked", 100, { actorId: "a_later" }),
    ]);
    expect(cue).toEqual({
      kind: "needs_control",
      sourceNodeId: "a_later",
      count: 0,
      label: "想听你的看法",
    });
  });

  it("needs_control falls back from a relevant event without actorId to decision then blocked actor then omitted source", () => {
    const withDecision = derivePetCueFromScene(scene({ decisions: [decision("d1")] }), [
      event("actor_blocked", 100),
    ]);
    expect(withDecision).toEqual({
      kind: "needs_control",
      sourceNodeId: "d1",
      count: 1,
      label: "想听你的看法",
    });

    const withBlockedActor = derivePetCueFromScene(
      scene({ actors: [actor("a1", { state: "blocked" })] }),
      [event("actor_blocked", 100)],
    );
    expect(withBlockedActor).toEqual({
      kind: "needs_control",
      sourceNodeId: "a1",
      count: 1,
      label: "想听你的看法",
    });

    const bare = derivePetCueFromScene(scene(), [event("actor_blocked", 100)]);
    expect(bare).toEqual({ kind: "needs_control", count: 0, label: "想听你的看法" });
    expect("sourceNodeId" in bare).toBe(false);
  });

  it("needs_control outranks deliverable_ready, collaborating and working signals", () => {
    const cue = derivePetCueFromScene(scene({ actors: [actor("a1", { state: "working" })] }), [
      event("decision_requested", 100, { actorId: "a1" }),
      event("deliverable_ready", 500, { actorId: "a1" }),
      event("actors_collaborating", 400, { actorId: "a1" }),
    ]);
    expect(cue.kind).toBe("needs_control");
    expect(cue.sourceNodeId).toBe("a1");
    expect(cue.count).toBe(0);
  });

  it("deliverable_ready when the latest event overall is deliverable_ready", () => {
    const cue = derivePetCueFromScene(scene({ actors: [actor("a1", { state: "working" })] }), [
      event("actor_started", 100, { actorId: "a1" }),
      event("actors_collaborating", 200, { actorId: "a1" }),
      event("deliverable_ready", 300, { actorId: "a9" }),
    ]);
    expect(cue).toEqual({
      kind: "deliverable_ready",
      sourceNodeId: "a9",
      count: 1,
      label: "带回好消息",
    });
  });

  it("deliverable_ready tie-breaks to the later event in input order", () => {
    const deliverableLast = derivePetCueFromScene(scene(), [
      event("actor_started", 100, { actorId: "a1" }),
      event("deliverable_ready", 100, { actorId: "a1" }),
    ]);
    expect(deliverableLast.kind).toBe("deliverable_ready");

    const startedLast = derivePetCueFromScene(scene(), [
      event("deliverable_ready", 100, { actorId: "a1" }),
      event("actor_started", 100, { actorId: "a1" }),
    ]);
    expect(startedLast).toEqual({
      kind: "working",
      sourceNodeId: "a1",
      count: 0,
      label: "忙碌干活",
    });
  });

  it("deliverable_ready only counts as latest, not when superseded by a newer event", () => {
    const cue = derivePetCueFromScene(scene(), [
      event("deliverable_ready", 100, { actorId: "a1" }),
      event("memory_updated", 200),
    ]);
    expect(cue).toEqual({ kind: "idle", label: "悠闲待命" });
  });

  it("deliverable_ready omits sourceNodeId when the event has no actorId", () => {
    const cue = derivePetCueFromScene(scene(), [event("deliverable_ready", 100)]);
    expect(cue).toEqual({ kind: "deliverable_ready", count: 1, label: "带回好消息" });
    expect("sourceNodeId" in cue).toBe(false);
  });

  it("collaborating outranks working and picks the latest collaborating event actorId then relatedActorId", () => {
    const fromActor = derivePetCueFromScene(scene({ actors: [actor("a1", { state: "working" })] }), [
      event("actors_collaborating", 100, { actorId: "a7", relatedActorId: "a8" }),
      event("actors_collaborating", 200, { actorId: "a9", relatedActorId: "a8" }),
      event("actor_started", 300, { actorId: "a1" }),
    ]);
    expect(fromActor).toEqual({
      kind: "collaborating",
      sourceNodeId: "a9",
      label: "团队配合中",
    });
    expect("count" in fromActor).toBe(false);

    const fromRelated = derivePetCueFromScene(scene(), [
      event("actors_collaborating", 100, { relatedActorId: "a8" }),
      event("actors_collaborating", 200, { actorId: "a9" }),
      event("actors_collaborating", 200, { relatedActorId: "a5" }),
    ]);
    expect(fromRelated).toEqual({
      kind: "collaborating",
      sourceNodeId: "a5",
      label: "团队配合中",
    });

    const bare = derivePetCueFromScene(scene(), [event("actors_collaborating", 100)]);
    expect(bare).toEqual({ kind: "collaborating", label: "团队配合中" });
    expect("sourceNodeId" in bare).toBe(false);
  });

  it("working from running actors picks the first working actor and running count", () => {
    const cue = derivePetCueFromScene(
      scene({
        actors: [
          actor("a3", { state: "working" }),
          actor("a1", { state: "idle" }),
          actor("a2", { state: "working" }),
        ],
      }),
    );
    expect(cue).toEqual({
      kind: "working",
      sourceNodeId: "a2",
      count: 2,
      label: "忙碌干活",
    });
  });

  it("working from events uses the latest started or progressed event actorId and scene running count", () => {
    const cue = derivePetCueFromScene(scene(), [
      event("actor_started", 100, { actorId: "a1" }),
      event("actor_progressed", 300, { actorId: "a3" }),
      event("actor_progressed", 200, { actorId: "a2" }),
    ]);
    expect(cue).toEqual({
      kind: "working",
      sourceNodeId: "a3",
      count: 0,
      label: "忙碌干活",
    });

    const noActor = derivePetCueFromScene(scene(), [event("actor_progressed", 100)]);
    expect(noActor).toEqual({ kind: "working", count: 0, label: "忙碌干活" });
    expect("sourceNodeId" in noActor).toBe(false);
  });

  it("does not mutate the events array", () => {
    const events = [
      event("actor_progressed", 200, { actorId: "a2" }),
      event("actor_started", 100, { actorId: "a1" }),
    ];
    const before = events.map((item) => item.id);
    derivePetCueFromScene(scene(), events);
    expect(events.map((item) => item.id)).toEqual(before);
  });
});
