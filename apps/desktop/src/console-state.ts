/**
 * Pure mapping from SingleProcessHub snapshots, streamed frame rows and persisted
 * alarms to the Factory Soft presentation state and the PetDock aggregate.
 */
import type { Factory } from "../../../packages/node/src/domain/factory.ts";
import type { ExternalBrainFrame } from "../../../packages/hub/src/external-brain-port.ts";
import type { ForemanAlarm } from "../../../packages/hub/src/foreman-alarms.ts";
import type { ConversationSnapshot } from "../../../packages/hub/src/foreman-conversation.ts";
import {
  attentionFactories,
  createForemanState,
  type ForemanDecision,
  type ForemanFactory,
  type ForemanState,
} from "./foreman-presentation";

export interface ConsoleActivityRow {
  readonly at: string;
  readonly summary: string;
  readonly kind: "text" | "thought" | "tool_call" | "tool_call_update" | "status" | "info";
}

export interface ConsoleSnapshot {
  readonly foreman: ForemanState;
  readonly activity: Readonly<Record<string, readonly ConsoleActivityRow[]>>;
  readonly alarms: readonly ForemanAlarm[];
  readonly activityOpen: Readonly<Record<string, boolean>>;
}

export interface PetAggregate {
  readonly mode: "idle" | "working" | "needs-attention";
  readonly label: string;
  readonly count: number;
}

/** Local `HH:MM` clock text for timestamps recorded by the console. */
export function formatClockTime(ms: number): string {
  const date = new Date(ms);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function frameActivity(frame: ExternalBrainFrame, at: string): ConsoleActivityRow {
  switch (frame.kind) {
    case "text":
      return { kind: "text", at, summary: frame.text };
    case "thought":
      return { kind: "thought", at, summary: `思考：${frame.text}` };
    case "tool_call":
      return { kind: "tool_call", at, summary: `调用工具：${frame.name}` };
    case "tool_call_update":
      return { kind: "tool_call_update", at, summary: `工具结果：${frame.status}` };
    case "status":
      // `status: "failed"` is an info-only activity row, never a turn failure or alarm.
      return { kind: "status", at, summary: `状态：${frame.status}` };
  }
}

export function alarmDecision(alarm: ForemanAlarm): ForemanDecision {
  return {
    decisionId: alarm.alarmId,
    turnId: "alarm",
    question: alarm.reason,
    options: [{ optionId: "acknowledge", label: "确认已阅" }],
  };
}

export function buildForemanState(input: {
  readonly factories: readonly Factory[];
  readonly conversations: Readonly<Record<string, ConversationSnapshot>>;
  readonly alarms: readonly ForemanAlarm[];
  readonly workingFactoryIds: ReadonlySet<string>;
  readonly activity?: Readonly<Record<string, readonly ConsoleActivityRow[]>>;
  readonly now?: () => number;
}): ForemanState {
  const nowMs = (input.now ?? Date.now)();
  const fallbackAt = formatClockTime(nowMs);

  const mapped: ForemanFactory[] = input.factories.map((factory) => {
    const entries = input.conversations[factory.id]?.entries ?? [];
    const lastHuman = [...entries].reverse().find((entry) => entry.role === "human");
    const lastForeman = [...entries].reverse().find((entry) => entry.role === "foreman");
    const openAlarms = input.alarms
      .filter((alarm) => alarm.acknowledgedAt === null && alarm.factoryId === factory.id)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

    let latestMs = Number.NEGATIVE_INFINITY;
    for (const entry of entries) {
      const ms = Date.parse(entry.occurredAt);
      if (!Number.isNaN(ms) && ms > latestMs) latestMs = ms;
    }
    for (const alarm of input.alarms) {
      if (alarm.factoryId !== factory.id) continue;
      const ms = Date.parse(alarm.createdAt);
      if (!Number.isNaN(ms) && ms > latestMs) latestMs = ms;
    }

    const status = input.workingFactoryIds.has(factory.id)
      ? ({ status: "working", statusText: "运行中" } as const)
      : factory.runState === "sleeping"
        ? ({ status: "sleeping", statusText: "休眠中" } as const)
        : openAlarms.length > 0
          ? ({ status: "waiting", statusText: "待你确认" } as const)
          : ({ status: "waiting", statusText: "待命" } as const);

    return {
      factoryId: factory.id,
      name: factory.name,
      status: status.status,
      statusText: status.statusText,
      updatedAt: Number.isFinite(latestMs) ? formatClockTime(latestMs) : fallbackAt,
      prompt: lastHuman?.text ?? "",
      reply: lastForeman?.text ?? "",
      activity: (input.activity?.[factory.id] ?? []).map(({ at, summary }) => ({ at, summary })),
      decision: openAlarms[0] === undefined ? null : alarmDecision(openAlarms[0]),
    };
  });

  return createForemanState(mapped);
}

export function petAggregate(state: ForemanState, working: boolean): PetAggregate {
  const count = attentionFactories(state).length;
  if (count > 0) return { mode: "needs-attention", label: `待我处理 · ${count}`, count };
  return petActivityFor(0, working);
}

export function petActivityFor(openAlarmCount: number, working: boolean): PetAggregate {
  if (openAlarmCount > 0) {
    return { mode: "needs-attention", label: `待我处理 · ${openAlarmCount}`, count: openAlarmCount };
  }
  if (working) return { mode: "working", label: "运行中", count: 0 };
  return { mode: "idle", label: "待命", count: 0 };
}
