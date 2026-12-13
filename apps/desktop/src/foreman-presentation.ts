/** Pure Factory Soft presentation state, keyed by stable factory identity.
 *
 * Interaction and state decisions are adapted from the pinned DesignMe Soft
 * approval queue, decision prompt and composer sources
 * (commit 4af23ba27e97c8df09dd8acde2e8dd5f71e11771). Factory decisions: drafts,
 * selection, destination capture and receipt matching live here, not in the
 * controls; the controls only present this state.
 *
 * Every selection, acknowledgement, pending answer and receipt belongs to one
 * `(decisionId, turnId)`; a new turn starts open. Every dispatch carries its
 * own `attemptId`, so a receipt replayed after a manual retry is stale. */

export type ForemanStatus = "waiting" | "working" | "sleeping" | "stale" | "unavailable";

/** Why a target cannot take a new message or answer. */
export type ReadOnlyReason = "unknown" | "sleeping" | "stale" | "unavailable";

/** The decision turn an answer state belongs to. */
export interface DecisionMark {
  readonly decisionId: string;
  readonly turnId: string;
}

export interface ForemanActivityEvent {
  /** The fixture clock's local time. Only recorded events are shown. */
  readonly at: string;
  readonly summary: string;
}

export interface ForemanDecisionOption {
  readonly optionId: string;
  readonly label: string;
  readonly hint?: string;
  readonly recommended?: boolean;
}

export interface ForemanDecision {
  readonly decisionId: string;
  readonly turnId: string;
  readonly question: string;
  readonly options: readonly ForemanDecisionOption[];
}

export interface ForemanFactory {
  readonly factoryId: string;
  readonly name: string;
  readonly status: ForemanStatus;
  /** Textual status parity with the roster: never inferred from the mark. */
  readonly statusText: string;
  readonly updatedAt: string;
  readonly prompt: string;
  readonly reply: string;
  /** Events the factory reported; an empty list means no disclosure. */
  readonly activity: readonly ForemanActivityEvent[];
  readonly decision: ForemanDecision | null;
}

/** The destination is captured when dispatch starts, so a later switch cannot
 * redirect the answer or its receipt. */
export interface PendingAnswer {
  readonly factoryId: string;
  readonly decisionId: string;
  readonly turnId: string;
  readonly optionId: string;
  readonly attemptId: string;
}

export interface PendingMessage {
  readonly factoryId: string;
  readonly text: string;
  readonly attemptId: string;
}

export interface ForemanSession {
  readonly messageDraft: string;
  /** The turn the answer fields below belong to; null before the first action. */
  readonly answerFor: DecisionMark | null;
  /** An explicit choice; null until the person picks one. */
  readonly selectedOptionId: string | null;
  /** Acknowledging only suppresses the reminder. */
  readonly acknowledged: boolean;
  /** Counts successful dispatches; mints a unique `attemptId` per send. */
  readonly attempts: number;
  readonly pending: PendingAnswer | null;
  readonly resolvedOptionId: string | null;
  readonly refusalReason: string | null;
  readonly sentMessages: readonly string[];
  readonly pendingMessage: PendingMessage | null;
  readonly messageRefusal: string | null;
}

export interface ForemanState {
  readonly factories: readonly ForemanFactory[];
  readonly sessions: Readonly<Record<string, ForemanSession>>;
  readonly selectedFactoryId: string | null;
}

export type DecisionStage = "none" | "open" | "acknowledged" | "answered" | "resolved" | "refused";

export type DispatchCommand =
  | { readonly kind: "message"; readonly factoryId: string; readonly text: string; readonly attemptId: string }
  | {
      readonly kind: "decision";
      readonly factoryId: string;
      readonly decisionId: string;
      readonly turnId: string;
      readonly optionId: string;
      readonly attemptId: string;
    };

export type CaptureFailure =
  | ReadOnlyReason
  | "no-decision"
  | "no-selection"
  | "already-pending"
  | "resolved"
  | "empty-message";

export interface CaptureResult {
  readonly state: ForemanState;
  readonly command: DispatchCommand | null;
  readonly failure: CaptureFailure | null;
}

export interface DecisionReceipt {
  readonly factoryId: string;
  readonly decisionId: string;
  readonly turnId: string;
  readonly attemptId: string;
  readonly kind: "confirmed" | "refused";
  readonly reason?: string;
}

export interface MessageReceipt {
  readonly factoryId: string;
  readonly text: string;
  readonly attemptId: string;
  readonly kind: "delivered" | "refused";
  readonly reason?: string;
}

export type ReceiptOutcome = "applied" | "stale" | "wrong-factory" | "unknown";

export interface ReceiptResult {
  readonly state: ForemanState;
  readonly outcome: ReceiptOutcome;
}

const EMPTY_SESSION: ForemanSession = {
  messageDraft: "",
  answerFor: null,
  selectedOptionId: null,
  acknowledged: false,
  attempts: 0,
  pending: null,
  resolvedOptionId: null,
  refusalReason: null,
  sentMessages: [],
  pendingMessage: null,
  messageRefusal: null,
};

export function createForemanState(
  factories: readonly ForemanFactory[],
  selectedFactoryId: string | null = factories[0]?.factoryId ?? null,
): ForemanState {
  const sessions: Record<string, ForemanSession> = {};
  for (const factory of factories) sessions[factory.factoryId] = EMPTY_SESSION;
  return { factories, sessions, selectedFactoryId };
}

export function factoryById(state: ForemanState, factoryId: string | null): ForemanFactory | null {
  if (factoryId === null) return null;
  return state.factories.find((factory) => factory.factoryId === factoryId) ?? null;
}

export function sessionOf(state: ForemanState, factoryId: string): ForemanSession {
  return state.sessions[factoryId] ?? EMPTY_SESSION;
}

function withSession(state: ForemanState, factoryId: string, patch: Partial<ForemanSession>): ForemanState {
  const session = sessionOf(state, factoryId);
  return { ...state, sessions: { ...state.sessions, [factoryId]: { ...session, ...patch } } };
}

/** Equal names stay distinguishable by their stable id. */
export function displayName(factory: ForemanFactory, factories: readonly ForemanFactory[]): string {
  const duplicated = factories.filter((candidate) => candidate.name === factory.name).length > 1;
  return duplicated ? `${factory.name} · ${factory.factoryId}` : factory.name;
}

export function readOnlyReason(factory: ForemanFactory | null): ReadOnlyReason | null {
  if (factory === null) return "unknown";
  if (factory.status === "sleeping") return "sleeping";
  if (factory.status === "stale") return "stale";
  if (factory.status === "unavailable") return "unavailable";
  return null;
}

export function readOnlyReasonText(reason: ReadOnlyReason): string {
  switch (reason) {
    case "unknown":
      return "找不到该工厂，暂时无法发送。";
    case "sleeping":
      return "工厂正在休眠，当前仅可查看记录。";
    case "stale":
      return "状态已过期，先等待 Foreman 刷新后再回复。";
    case "unavailable":
      return "连接不可用，暂时无法发送。";
  }
}

/** The session's answer state, only while it still belongs to `decision`. */
function currentMark(
  session: ForemanSession,
  decision: ForemanDecision | null,
): DecisionMark | null {
  if (decision === null || session.answerFor === null) return null;
  return session.answerFor.decisionId === decision.decisionId &&
    session.answerFor.turnId === decision.turnId
    ? session.answerFor
    : null;
}

export function decisionStage(state: ForemanState, factoryId: string): DecisionStage {
  const factory = factoryById(state, factoryId);
  if (factory?.decision == null) return "none";
  const session = sessionOf(state, factoryId);
  if (currentMark(session, factory.decision) === null) return "open";
  if (session.resolvedOptionId !== null) return "resolved";
  if (session.pending !== null) return "answered";
  if (session.refusalReason !== null) return "refused";
  if (session.acknowledged) return "acknowledged";
  return "open";
}

/** A choice from an earlier turn is not an answer to the current one. */
export function selectedOptionId(state: ForemanState, factoryId: string): string | null {
  const factory = factoryById(state, factoryId);
  const session = sessionOf(state, factoryId);
  return currentMark(session, factory?.decision ?? null) === null ? null : session.selectedOptionId;
}

export function resolvedOptionId(state: ForemanState, factoryId: string): string | null {
  const factory = factoryById(state, factoryId);
  const session = sessionOf(state, factoryId);
  return currentMark(session, factory?.decision ?? null) === null ? null : session.resolvedOptionId;
}

export function refusalReason(state: ForemanState, factoryId: string): string | null {
  const factory = factoryById(state, factoryId);
  const session = sessionOf(state, factoryId);
  return currentMark(session, factory?.decision ?? null) === null ? null : session.refusalReason;
}

export function isAcknowledged(state: ForemanState, factoryId: string): boolean {
  const factory = factoryById(state, factoryId);
  const session = sessionOf(state, factoryId);
  return currentMark(session, factory?.decision ?? null) !== null && session.acknowledged;
}

/** Acknowledged, open and refused decisions still need the person; an answered
 * one waits for the Foreman, and a resolved one needs nobody. */
export function needsAttention(state: ForemanState, factoryId: string): boolean {
  const stage = decisionStage(state, factoryId);
  return stage === "open" || stage === "acknowledged" || stage === "refused";
}

export function attentionFactories(state: ForemanState): readonly ForemanFactory[] {
  return state.factories.filter((factory) => needsAttention(state, factory.factoryId));
}

export function selectFactory(state: ForemanState, factoryId: string): ForemanState {
  return factoryById(state, factoryId) === null ? state : { ...state, selectedFactoryId: factoryId };
}

export function updateMessageDraft(state: ForemanState, factoryId: string, text: string): ForemanState {
  if (factoryById(state, factoryId) === null) return state;
  return withSession(state, factoryId, { messageDraft: text, messageRefusal: null });
}

export function selectDecisionOption(state: ForemanState, factoryId: string, optionId: string): ForemanState {
  const factory = factoryById(state, factoryId);
  const decision = factory?.decision;
  if (factory === null || decision == null) return state;
  if (readOnlyReason(factory) !== null) return state;
  const stage = decisionStage(state, factoryId);
  if (stage === "answered" || stage === "resolved") return state;
  if (!decision.options.some((option) => option.optionId === optionId)) return state;
  const session = sessionOf(state, factoryId);
  const sameTurn = currentMark(session, decision) !== null;
  return withSession(state, factoryId, {
    selectedOptionId: optionId,
    answerFor: { decisionId: decision.decisionId, turnId: decision.turnId },
    // A new turn clears every answer field that belonged to the old turn.
    acknowledged: sameTurn ? session.acknowledged : false,
    resolvedOptionId: sameTurn ? session.resolvedOptionId : null,
    pending: sameTurn ? session.pending : null,
    refusalReason: null,
  });
}

export function acknowledgeDecision(state: ForemanState, factoryId: string): ForemanState {
  const decision = factoryById(state, factoryId)?.decision;
  const stage = decisionStage(state, factoryId);
  if (decision == null || (stage !== "open" && stage !== "refused")) return state;
  const session = sessionOf(state, factoryId);
  const sameTurn = currentMark(session, decision) !== null;
  return withSession(state, factoryId, {
    acknowledged: true,
    answerFor: { decisionId: decision.decisionId, turnId: decision.turnId },
    // A new turn clears the old turn's answer fields; an acknowledgment is not
    // an answer and must not revive the previous turn's choice or refusal.
    selectedOptionId: sameTurn ? session.selectedOptionId : null,
    resolvedOptionId: sameTurn ? session.resolvedOptionId : null,
    pending: sameTurn ? session.pending : null,
    refusalReason: sameTurn ? session.refusalReason : null,
  });
}

/** Clears the message draft only after the destination is captured; a refused
 * receipt puts it back, and nothing is retried automatically. */
export function captureMessage(state: ForemanState, factoryId: string): CaptureResult {
  const factory = factoryById(state, factoryId);
  const reason = readOnlyReason(factory);
  if (reason !== null) return { state, command: null, failure: reason };
  const session = sessionOf(state, factoryId);
  const text = session.messageDraft.trim();
  if (text === "") return { state, command: null, failure: "empty-message" };
  if (session.pendingMessage !== null) return { state, command: null, failure: "already-pending" };
  const attemptId = `${factoryId}#${session.attempts + 1}`;
  return {
    state: withSession(state, factoryId, {
      messageDraft: "",
      pendingMessage: { factoryId, text, attemptId },
      // A deliberate retry replaces the previous refusal notice.
      messageRefusal: null,
      attempts: session.attempts + 1,
    }),
    command: { kind: "message", factoryId, text, attemptId },
    failure: null,
  };
}

/** One explicit selection plus one confirmation sends one answer. The pending
 * answer stores the destination before dispatch. */
export function captureDecision(state: ForemanState, factoryId: string): CaptureResult {
  const factory = factoryById(state, factoryId);
  if (factory === null) return { state, command: null, failure: "unknown" };
  const reason = readOnlyReason(factory);
  if (reason !== null) return { state, command: null, failure: reason };
  const decision = factory.decision;
  if (decision == null) return { state, command: null, failure: "no-decision" };
  const stage = decisionStage(state, factoryId);
  if (stage === "resolved") return { state, command: null, failure: "resolved" };
  if (stage === "answered") return { state, command: null, failure: "already-pending" };
  const session = sessionOf(state, factoryId);
  const optionId = currentMark(session, decision) === null ? null : session.selectedOptionId;
  if (optionId === null || !decision.options.some((option) => option.optionId === optionId)) {
    return { state, command: null, failure: "no-selection" };
  }
  const attemptId = `${factoryId}#${session.attempts + 1}`;
  return {
    state: withSession(state, factoryId, {
      pending: {
        factoryId,
        decisionId: decision.decisionId,
        turnId: decision.turnId,
        optionId,
        attemptId,
      },
      answerFor: { decisionId: decision.decisionId, turnId: decision.turnId },
      attempts: session.attempts + 1,
      resolvedOptionId: null,
      refusalReason: null,
    }),
    command: {
      kind: "decision",
      factoryId,
      decisionId: decision.decisionId,
      turnId: decision.turnId,
      optionId,
      attemptId,
    },
    failure: null,
  };
}

function pendingOwner(state: ForemanState, decisionId: string, turnId: string): string | null {
  for (const [factoryId, session] of Object.entries(state.sessions)) {
    if (session.pending?.decisionId === decisionId && session.pending.turnId === turnId) return factoryId;
  }
  return null;
}

/** Applies only a receipt for the captured `(factoryId, decisionId, turnId)`;
 * late, duplicate and wrong-factory receipts leave the state untouched. */
export function applyDecisionReceipt(state: ForemanState, receipt: DecisionReceipt): ReceiptResult {
  const factory = factoryById(state, receipt.factoryId);
  if (factory === null) return { state, outcome: "unknown" };
  const session = sessionOf(state, receipt.factoryId);
  const pending = session.pending;
  if (pending === null) {
    const owner = pendingOwner(state, receipt.decisionId, receipt.turnId);
    return { state, outcome: owner !== null && owner !== receipt.factoryId ? "wrong-factory" : "stale" };
  }
  if (pending.factoryId !== receipt.factoryId) return { state, outcome: "wrong-factory" };
  if (pending.decisionId !== receipt.decisionId || pending.turnId !== receipt.turnId) {
    return { state, outcome: "stale" };
  }
  if (pending.attemptId !== receipt.attemptId) return { state, outcome: "stale" };
  // The model advanced past the pending turn: its receipt can no longer settle
  // anything, even before the next turn has an interaction.
  if (
    factory.decision === null ||
    factory.decision.decisionId !== pending.decisionId ||
    factory.decision.turnId !== pending.turnId
  ) {
    return { state, outcome: "stale" };
  }
  if (receipt.kind === "confirmed") {
    return {
      state: withSession(state, pending.factoryId, {
        pending: null,
        resolvedOptionId: pending.optionId,
        selectedOptionId: pending.optionId,
        refusalReason: null,
      }),
      outcome: "applied",
    };
  }
  return {
    state: withSession(state, pending.factoryId, {
      pending: null,
      resolvedOptionId: null,
      selectedOptionId: pending.optionId,
      refusalReason: receipt.reason ?? "DISPATCH_REFUSED",
    }),
    outcome: "applied",
  };
}

/** Delivered messages join the thread; a refusal restores the target's draft
 * without resending it. */
export function applyMessageReceipt(state: ForemanState, receipt: MessageReceipt): ReceiptResult {
  const factory = factoryById(state, receipt.factoryId);
  if (factory === null) return { state, outcome: "unknown" };
  const session = sessionOf(state, receipt.factoryId);
  const pending = session.pendingMessage;
  if (pending === null) return { state, outcome: "stale" };
  if (pending.factoryId !== receipt.factoryId) return { state, outcome: "wrong-factory" };
  if (pending.text !== receipt.text) return { state, outcome: "stale" };
  if (pending.attemptId !== receipt.attemptId) return { state, outcome: "stale" };
  if (receipt.kind === "delivered") {
    return {
      state: withSession(state, pending.factoryId, {
        pendingMessage: null,
        sentMessages: [...session.sentMessages, pending.text],
        messageRefusal: null,
      }),
      outcome: "applied",
    };
  }
  // The composer locks while a message is pending, so this only matters when a
  // consumer edited the draft directly: keep both texts rather than lose one.
  const kept = session.messageDraft.trim();
  return {
    state: withSession(state, pending.factoryId, {
      pendingMessage: null,
      messageDraft:
        kept === "" || kept === pending.text ? pending.text : `${pending.text}\n${kept}`,
      messageRefusal: receipt.reason ?? "DISPATCH_REFUSED",
    }),
    outcome: "applied",
  };
}
