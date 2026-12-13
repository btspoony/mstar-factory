import { signal } from "nsh";
import {
  applyDecisionReceipt,
  applyMessageReceipt,
  captureDecision,
  captureMessage,
  createForemanState,
  selectDecisionOption,
  selectFactory,
  sessionOf,
  updateMessageDraft,
  acknowledgeDecision,
  type ForemanFactory,
  type ForemanState,
} from "../../src/foreman-presentation";

// Deterministic fixture data for the Factory Soft native preview. Nothing here
// reaches a service, a store or a worker; every state is local and repeatable.

export type ScenarioId = "default" | "duplicate" | "stale" | "unavailable" | "empty" | "refused";

export const SCENARIOS: readonly { readonly id: ScenarioId; readonly label: string }[] = [
  { id: "default", label: "默认" },
  { id: "duplicate", label: "同名" },
  { id: "stale", label: "过期" },
  { id: "unavailable", label: "不可达" },
  { id: "empty", label: "空" },
  { id: "refused", label: "拒绝" },
];

const SCOPE_DECISION = {
  decisionId: "scope",
  turnId: "turn-1",
  question: "这次发布包含历史记录吗？",
  options: [
    {
      optionId: "core-only",
      label: "先发布核心功能",
      hint: "历史记录另行安排",
      recommended: true,
    },
    {
      optionId: "together",
      label: "一起发布",
      hint: "等兼容性检查结束后再发布",
    },
  ],
} as const;

function baseFactories(): readonly ForemanFactory[] {
  return [
    {
      factoryId: "harness",
      name: "MStar Harness",
      status: "waiting",
      statusText: "等你决定",
      updatedAt: "14:32",
      prompt: "先帮我梳理一下这次的发布范围。",
      reply:
        "核心功能已经验证通过。导入历史记录还需要补一次兼容性检查，可以单独发布。",
      activity: [
        { at: "14:12", summary: "收到发布范围整理任务" },
        { at: "14:26", summary: "核心功能验证通过" },
        { at: "14:32", summary: "请求确认历史记录的交付范围" },
      ],
      decision: SCOPE_DECISION,
    },
    {
      factoryId: "spoke",
      name: "Spoke",
      status: "working",
      statusText: "核对变更",
      updatedAt: "14:30",
      prompt: "整理今天的代码变更，标出需要我看的部分。",
      reply: "已整理提交记录，正在核对两处接口变更。完成后我会把有影响的调用方列给你。",
      activity: [
        { at: "14:21", summary: "收到变更整理任务" },
        { at: "14:28", summary: "提交记录已整理" },
        { at: "14:30", summary: "开始核对接口变更" },
      ],
      decision: null,
    },
    {
      factoryId: "nexus",
      name: "Nexus",
      status: "sleeping",
      statusText: "休眠中",
      updatedAt: "昨天 18:10",
      prompt: "完成交接后，今天就到这里。",
      reply: "交接记录已保存。工厂已休眠，不会接收新消息。",
      activity: [
        { at: "17:58", summary: "交接记录已保存" },
        { at: "18:10", summary: "工厂进入休眠" },
      ],
      decision: null,
    },
  ];
}

function withHarnessStatus(
  status: ForemanFactory["status"],
  statusText: string,
): readonly ForemanFactory[] {
  return baseFactories().map((factory) =>
    factory.factoryId === "harness" ? { ...factory, status, statusText } : factory,
  );
}

function duplicateFactories(): readonly ForemanFactory[] {
  const [harness, spoke] = baseFactories();
  return [
    harness,
    { ...spoke, factoryId: "spoke-a", updatedAt: "14:29" },
    {
      ...spoke,
      factoryId: "spoke-b",
      name: "Spoke",
      status: "sleeping",
      statusText: "休眠中",
      updatedAt: "11:02",
      // No reported events: the roster entry must show no activity disclosure.
      activity: [],
      decision: null,
    },
  ];
}

function refusedState(factories: readonly ForemanFactory[]): ForemanState {
  let state = createForemanState(factories, "harness");
  state = selectDecisionOption(state, "harness", "core-only");
  state = captureDecision(state, "harness").state;
  const answer = sessionOf(state, "harness").pending!;
  state = applyDecisionReceipt(state, {
    factoryId: "harness",
    decisionId: answer.decisionId,
    turnId: answer.turnId,
    attemptId: answer.attemptId,
    kind: "refused",
    reason: "等待 Foreman 空闲",
  }).state;
  state = updateMessageDraft(state, "harness", "先发布核心功能");
  state = captureMessage(state, "harness").state;
  const message = sessionOf(state, "harness").pendingMessage!;
  return applyMessageReceipt(state, {
    factoryId: "harness",
    text: message.text,
    attemptId: message.attemptId,
    kind: "refused",
    reason: "工厂暂不接收消息",
  }).state;
}

export function createScenarioState(id: ScenarioId): ForemanState {
  switch (id) {
    case "default":
      return createForemanState(baseFactories(), "harness");
    case "duplicate":
      return createForemanState(duplicateFactories(), "spoke-a");
    case "stale":
      return createForemanState(withHarnessStatus("stale", "状态已过期"), "harness");
    case "unavailable":
      return createForemanState(withHarnessStatus("unavailable", "连接不可用"), "harness");
    case "empty":
      return createForemanState([], null);
    case "refused":
      return refusedState(baseFactories());
  }
}

export function createProbeStore() {
  const scenario = signal<ScenarioId>("default");
  const state = signal<ForemanState>(createScenarioState("default"));
  const filtered = signal(false);
  const activityOpen = signal<Readonly<Record<string, boolean>>>({});

  const selectedFactoryId = () => state().selectedFactoryId;

  return {
    scenario,
    state,
    filtered,
    activityOpen,
    chooseScenario(next: ScenarioId) {
      scenario.set(next);
      state.set(createScenarioState(next));
      filtered.set(false);
      activityOpen.set({});
    },
    select(factoryId: string) {
      state.set(selectFactory(state(), factoryId));
    },
    toggleAttention() {
      filtered.set(!filtered());
    },
    toggleActivity(factoryId: string) {
      activityOpen.set({ ...activityOpen(), [factoryId]: !activityOpen()[factoryId] });
    },
    editMessage(text: string) {
      const factoryId = selectedFactoryId();
      if (factoryId !== null) state.set(updateMessageDraft(state(), factoryId, text));
    },
    sendMessage() {
      const factoryId = selectedFactoryId();
      if (factoryId !== null) state.set(captureMessage(state(), factoryId).state);
    },
    selectOption(optionId: string) {
      const factoryId = selectedFactoryId();
      if (factoryId !== null) state.set(selectDecisionOption(state(), factoryId, optionId));
    },
    acknowledge() {
      const factoryId = selectedFactoryId();
      if (factoryId !== null) state.set(acknowledgeDecision(state(), factoryId));
    },
    confirmDecision() {
      const factoryId = selectedFactoryId();
      if (factoryId !== null) state.set(captureDecision(state(), factoryId).state);
    },
    /** Probe-only deterministic receipt: there is no live backend. */
    applyReceipt(kind: "confirmed" | "refused") {
      const factoryId = selectedFactoryId();
      if (factoryId === null) return;
      const session = sessionOf(state(), factoryId);
      if (session.pending !== null) {
        state.set(
          applyDecisionReceipt(state(), {
            factoryId: session.pending.factoryId,
            decisionId: session.pending.decisionId,
            turnId: session.pending.turnId,
            attemptId: session.pending.attemptId,
            kind,
            reason: kind === "refused" ? "Foreman 拒绝了这次回复" : undefined,
          }).state,
        );
        return;
      }
      if (session.pendingMessage !== null) {
        state.set(
          applyMessageReceipt(state(), {
            factoryId: session.pendingMessage.factoryId,
            text: session.pendingMessage.text,
            attemptId: session.pendingMessage.attemptId,
            kind: kind === "confirmed" ? "delivered" : "refused",
            reason: kind === "refused" ? "工厂暂不接收消息" : undefined,
          }).state,
        );
      }
    },
  };
}
