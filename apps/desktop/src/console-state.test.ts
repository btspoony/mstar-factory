import { expect, test } from "nsh/test";
import type { Factory } from "../../../packages/node/src/domain/factory.ts";
import type { ConversationSnapshot } from "../../../packages/hub/src/foreman-conversation.ts";
import type { ForemanAlarm } from "../../../packages/hub/src/foreman-alarms.ts";
import {
  alarmDecision,
  buildForemanState,
  engineDispatchCapability,
  factoryRefusalText,
  formatClockTime,
  frameActivity,
  isTerminalWorkerState,
  petActivityFor,
  petAggregate,
  watchPetActivity,
  workerActivityFor,
  workerProfileForEngine,
} from "./console-state";

const factory = (id: string, name: string, runState: Factory["runState"] = "running"): Factory => ({
  id: id as Factory["id"],
  name,
  charterPath: null,
  runState,
});

const alarm = (
  alarmId: string,
  factoryId: string | null,
  createdAt: string,
  acknowledgedAt: string | null = null,
): ForemanAlarm => ({
  alarmId,
  factoryId,
  reason: `告警 ${alarmId}`,
  createdAt,
  acknowledgedAt,
});

test("frameActivity maps all five frame kinds, with status failed as a plain info row", () => {
  const cases = [
    [{ kind: "text", text: "你好" }, "14:01", "text", "你好"],
    [{ kind: "thought", text: "核对范围" }, "14:02", "thought", "思考：核对范围"],
    [{ kind: "tool_call", callId: "c1", name: "rg" }, "14:03", "tool_call", "调用工具：rg"],
    [
      { kind: "tool_call_update", callId: "c1", status: "completed" },
      "14:04",
      "tool_call_update",
      "工具结果：completed",
    ],
    [{ kind: "status", status: "failed" }, "14:05", "status", "状态：failed"],
  ] as const;
  for (const [frame, at, kind, summary] of cases) {
    expect(frameActivity(frame, at)).toEqual({ kind, at, summary });
  }
});

test("alarmDecision maps an alarm to one explicit acknowledge option", () => {
  const mapped = alarmDecision(alarm("a1", "f1", "2026-12-25T10:00:00.000Z"));
  expect(mapped).toEqual({
    decisionId: "a1",
    turnId: "alarm",
    question: "告警 a1",
    options: [{ optionId: "acknowledge", label: "确认已阅" }],
  });
});

test("buildForemanState maps name, status priority, prompt/reply, activity and newest open alarm", () => {
  const t1 = "2026-12-25T14:20:00.000Z";
  const t2 = "2026-12-25T14:32:00.000Z";
  const t3 = "2026-12-25T14:35:00.000Z";
  const conversations: Record<string, ConversationSnapshot> = {
    f1: {
      factoryName: "Alpha",
      entries: [
        { sequence: 1, occurredAt: t1, role: "human", text: "第一条指令" },
        { sequence: 2, occurredAt: t2, role: "foreman", text: "中间回复" },
        { sequence: 3, occurredAt: t2, role: "human", text: "最新指令" },
        { sequence: 4, occurredAt: t3, role: "foreman", text: "最新回复" },
      ],
      turn: { inFlight: false, humanSequence: 3 },
    },
  };
  const alarms = [
    alarm("old-open", "f1", "2026-12-25T14:25:00.000Z"),
    alarm("acked", "f1", "2026-12-25T14:34:00.000Z", "2026-12-25T14:36:00.000Z"),
    alarm("new-open", "f1", "2026-12-25T14:31:00.000Z"),
    alarm("other", "f2", "2026-12-25T14:33:00.000Z"),
  ];
  const state = buildForemanState({
    factories: [factory("f1", "Alpha"), factory("f2", "Sleepy", "sleeping"), factory("f3", "Working"), factory("f4", "Idle")],
    conversations,
    alarms,
    workingFactoryIds: new Set(["f3"]),
    activity: { f1: [{ kind: "thought", at: "14:21", summary: "思考：先列提纲" }] },
    now: () => Date.parse("2026-12-25T15:00:00.000Z"),
  });

  expect(state.selectedFactoryId).toBe("f1");
  expect(state.factories).toHaveLength(4);

  const alpha = state.factories[0];
  expect(alpha?.name).toBe("Alpha");
  expect(alpha?.status).toBe("waiting");
  expect(alpha?.statusText).toBe("待你确认");
  expect(alpha?.prompt).toBe("最新指令");
  expect(alpha?.reply).toBe("最新回复");
  expect(alpha?.updatedAt).toBe(formatClockTime(Date.parse(t3)));
  expect(alpha?.activity).toEqual([{ at: "14:21", summary: "思考：先列提纲" }]);
  expect(alpha?.decision?.decisionId).toBe("new-open");
  expect(alpha?.decision?.options).toEqual([{ optionId: "acknowledge", label: "确认已阅" }]);

  const sleepy = state.factories[1];
  expect(sleepy?.status).toBe("sleeping");
  expect(sleepy?.statusText).toBe("休眠中");
  expect(sleepy?.prompt).toBe("");
  expect(sleepy?.reply).toBe("");
  expect(sleepy?.decision?.decisionId).toBe("other");
  expect(sleepy?.updatedAt).toBe(formatClockTime(Date.parse("2026-12-25T14:33:00.000Z")));

  const working = state.factories[2];
  expect(working?.status).toBe("working");
  expect(working?.statusText).toBe("运行中");

  const idle = state.factories[3];
  expect(idle?.status).toBe("waiting");
  expect(idle?.statusText).toBe("待命");
  expect(idle?.decision).toBeNull();
  expect(idle?.updatedAt).toBe(formatClockTime(Date.parse("2026-12-25T15:00:00.000Z")));

  expect(buildForemanState({
    factories: [],
    conversations: {},
    alarms: [],
    workingFactoryIds: new Set(),
  }).selectedFactoryId).toBeNull();
});

test("petAggregate and petActivityFor cover needs-attention, working and idle", () => {
  const withAlarm = buildForemanState({
    factories: [factory("f1", "Alpha")],
    conversations: {},
    alarms: [alarm("a1", "f1", "2026-12-25T14:00:00.000Z")],
    workingFactoryIds: new Set(["f1"]),
  });
  expect(petAggregate(withAlarm, true)).toEqual({
    mode: "needs-attention",
    label: "待我处理 · 1",
    count: 1,
  });
  expect(petAggregate(withAlarm, false).count).toBe(1);

  const calm = buildForemanState({
    factories: [factory("f1", "Alpha")],
    conversations: {},
    alarms: [],
    workingFactoryIds: new Set(),
  });
  expect(petAggregate(calm, true)).toEqual({ mode: "working", label: "运行中", count: 0 });
  expect(petAggregate(calm, false)).toEqual({ mode: "idle", label: "待命", count: 0 });

  expect(petActivityFor(3, true)).toEqual({ mode: "needs-attention", label: "待我处理 · 3", count: 3 });
  expect(petActivityFor(0, true)).toEqual({ mode: "working", label: "运行中", count: 0 });
  expect(petActivityFor(0, false)).toEqual({ mode: "idle", label: "待命", count: 0 });
});

test("isTerminalWorkerState matches the canonical 3-state terminal set case-insensitively", () => {
  for (const [state, expected] of [
    ["finished", true],
    ["exited", true],
    ["closed", true],
    ["FINISHED", true],
    ["Exited", true],
    ["done", false],
    ["working", false],
    ["idle", false],
  ] as const) {
    expect(isTerminalWorkerState(state)).toBe(expected);
  }
});

test("workerActivityFor counts active workers and petActivityFor prefers attention then workers", () => {
  const workers = [
    { address: "w1", state: "working", labels: {} },
    { address: "w2", state: "idle", labels: {} },
    { address: "w3", state: "finished", labels: {} },
    { address: "w4", state: "EXITED", labels: {} },
    { address: "w5", state: "closed", labels: {} },
  ];
  expect(workerActivityFor(workers)).toEqual({ active: 2 });
  expect(workerActivityFor(workers.slice(2))).toEqual({ active: 0 });
  expect(petActivityFor(0, false, 2)).toEqual({ mode: "working", label: "运行中", count: 0 });
  expect(petActivityFor(0, false, 0)).toEqual({ mode: "idle", label: "待命", count: 0 });
  expect(petActivityFor(2, false, 5)).toEqual({
    mode: "needs-attention",
    label: "待我处理 · 2",
    count: 2,
  });
});

test("workerProfileForEngine maps the closed whitelist and returns null for unknown or missing engines", () => {
  for (const profile of ["omp", "codex", "claude", "dsh", "pi", "opencode"]) {
    expect(workerProfileForEngine(profile)).toBe(profile);
  }
  for (const unknown of ["unknown", "", "__proto__", "toString", null, undefined]) {
    expect(workerProfileForEngine(unknown)).toBeNull();
  }
});

test("factoryRefusalText maps codes to calm Chinese messages without raw code or path leakage", () => {
  expect(factoryRefusalText("REPO_INVALID")).toBe("无法挂载：不是 Git 仓库根目录");
  expect(factoryRefusalText("LABEL_MISMATCH")).toContain("标签");
  expect(factoryRefusalText("GITIGNORE_MISSING_MSTAR")).toContain(".mstar/");
  expect(factoryRefusalText("/tmp/secret-path FAILED")).toBe("操作未完成，请稍后重试");
});

test("engineDispatchCapability marks the 6 whitelisted engines supported and returns honest Chinese notices otherwise", () => {
  for (const engine of ["codex", "claude", "opencode", "dsh", "pi", "omp"]) {
    expect(engineDispatchCapability(engine)).toEqual({ supported: true, notice: null });
  }
  for (const engine of ["kimi", "cursor-agent", "agy"]) {
    const cap = engineDispatchCapability(engine);
    expect(cap.supported).toBe(false);
    expect(cap.notice).toContain("团队分工");
    expect(cap.notice).toContain(engine);
  }
  const missing = engineDispatchCapability(null);
  expect(missing.supported).toBe(false);
  expect(missing.notice).toContain("团队分工");
});

test("watchPetActivity sums openAlarms + outboxL2 + mstarView and refreshes immediately on scene events", () => {
  let alarms: ForemanAlarm[] = [
    alarm("a1", "f1", "2026-12-25T14:00:00.000Z"),
    alarm("a2", "f1", "2026-12-25T14:01:00.000Z", "2026-12-25T14:02:00.000Z"),
  ];
  let pending = { outboxL2: 2, mstarView: 3 };
  let working = false;
  const sceneListeners = new Set<(event: unknown) => void>();
  const busListeners = new Set<(event: unknown) => void>();
  const published: { mode: string; label: string; count: number; activeWorkers?: number }[] = [];

  const stop = watchPetActivity(
    {
      bus: {
        onAny: (listener) => {
          busListeners.add(listener as (event: unknown) => void);
          return () => busListeners.delete(listener as (event: unknown) => void);
        },
      },
      listAlarms: () => alarms,
      turnActive: () => working,
      listFactories: () => [],
      pendingDecisionCounts: () => pending,
      subscribeSceneEvents: (listener) => {
        sceneListeners.add(listener);
        return () => sceneListeners.delete(listener);
      },
    },
    (activity) => published.push(activity),
  );

  expect(published[published.length - 1]).toEqual({
    mode: "needs-attention",
    label: "待我处理 · 6",
    count: 6,
    activeWorkers: 0,
  });

  // Clearing alarms and decisions drops the badge back to idle on scene event.
  alarms = [];
  pending = { outboxL2: 0, mstarView: 0 };
  for (const listener of sceneListeners) listener({ kind: "harness_refreshed" });
  expect(published[published.length - 1]).toEqual({
    mode: "idle",
    label: "待命",
    count: 0,
    activeWorkers: 0,
  });

  // A new mstar_view decision raises the badge immediately via scene event.
  pending = { outboxL2: 0, mstarView: 2 };
  for (const listener of sceneListeners) listener({ kind: "harness_refreshed" });
  expect(published[published.length - 1]).toEqual({
    mode: "needs-attention",
    label: "待我处理 · 2",
    count: 2,
    activeWorkers: 0,
  });

  // Unsubscribe cleans up scene listeners so later events do not publish.
  stop();
  expect(sceneListeners.size).toBe(0);
  working = true;
  const countAfterStop = published.length;
  for (const listener of sceneListeners) listener({ kind: "harness_refreshed" });
  expect(published.length).toBe(countAfterStop);
});
